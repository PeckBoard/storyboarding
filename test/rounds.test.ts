// More fix rounds (src/rounds.ts; docs/WRITER.md, More Fix Rounds): a run that
// closed with open findings is reopened with `more_rounds` and worked to its
// end, through the real dispatch.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetChecks, reviewBound } from "../src/autopilot";
import { getRound } from "../src/fixdesk";
import { getLedgerEntry, ledgerLite } from "../src/records";
import { arbiterApply } from "../src/room";
import { comparesPanes, planCases, unchangedSince } from "../src/rounds";
import { getEnv, getReview, listReviews, putEnv, putReview, putRun } from "../src/store";
import { emptyEnv } from "../src/types";
import { type Auto, BOX, FIX_MODEL, HAND_POSE, USER, arb, arbitrate, ended, err, everySaid, expireWindow, ok, personWords, png, post, reviewAs, run, seedAuto, timer, triage } from "./autoSeed";
import { BIG_ID, bigDocs, closedRun } from "./bigSeed.mjs";
import { hostCalls, runHost, setHandlers } from "./fakeHost";

beforeEach(() => {
  forgetChecks();
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
});
afterEach(() => void vi.useRealTimers());

const led = (s: Auto) => ledgerLite(s.runId);
const byMsg = (s: Auto, m: string) => led(s).find((e) => e.message.includes(m))!;

/// A run that closed with findings on panes 1, 2, 3 and 5 and no fix made.
function closed(): Auto {
  const s = seedAuto({ fixModel: null, roles: ["anatomy", "geospatial"] });
  const small = { box: BOX };
  reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, {
    1: [{ message: "Thumb on the wrong side", ...small }],
    2: ["Ear stud", "Collar seam", "Boot strap", "Belt buckle", "Hair length"].map((m) => ({ message: `${m} is wrong`, severity: "MINOR", ...small })),
    5: [{ message: "Whole posture is off" }],
  });
  reviewAs(s.reviewId, "geospatial", { sessionId: "r-g" }, {
    2: [{ message: "Hatch is behind the camera here", ...small }],
    3: [{ message: "Alex stands outside the modelled lens", ...small }],
  });
  triage(s, s.reviewId, { sessionId: "fr-1" }, () => ({ status: "open" }));
  ended("fr-1");
  expect(run(s.runId)).toMatchObject({ status: "closed", outcome: "closed_with_open_findings", open_findings: 9 });
  // The model the drawings are measured against, and a fix model.
  putEnv({
    ...emptyEnv(s.runId, 1, new Date().toISOString()),
    committed: true,
    rooms: [{ id: "A", name: "Airlock", x: 0, y: 0, w: 12, h: 9, level: 0 }],
    cameras: { "3": { x: 1, y: 1, z: 1.5, yawDeg: 0, pitchDeg: 0, fovDeg: 50, aspect: 1.67 } },
  } as any);
  const r = run(s.runId);
  putRun({ ...r, env_rev: 1, settings: { ...r.settings, fix_model: FIX_MODEL } } as any);
  vi.setSystemTime(Date.now() + 60_000);
  return s;
}

function reopen(s: Auto, more_rounds: number): any {
  const dry = ok("sbr_resume", { run_id: s.runId, more_rounds }, USER);
  expect(run(s.runId).status).toBe("closed");
  return ok("sbr_resume", { run_id: s.runId, more_rounds, dry_run: false, confirm: dry.confirm }, USER);
}

function newest(s: Auto) {
  const all = listReviews(run(s.runId));
  return all[all.length - 1];
}

/// The fix desk hands in an image for every ticket of the round.
function paint(s: Auto, reviewId: string): void {
  for (let guard = 0; guard < 30; guard++) {
    const round = getRound(s.runId, reviewId)!;
    if (round.status !== "working") return;
    const sid = { sessionId: round.session_id! };
    const t = round.tickets.find((x) => x.id === round.current)!;
    if (t.kind === "limb") ok("sbr_pose", { ticket_id: t.id, ...HAND_POSE }, sid);
    // Painted over the set plan; nobody is modelled in this one.
    if (t.whole && t.mock) expect(ok("sbr_pose", { ticket_id: t.id, figures: [] }, sid)).toMatchObject({ ready: true });
    const path = `.storyboards/${s.runId}/fixes/${t.id}.png`;
    s.host.files[path] = png(100, 80, `fixed ${t.id}`);
    ok("sbr_fix_proposed", { ticket_id: t.id, path }, sid);
    ended(sid);
  }
  throw new Error("the fix desk never finished");
}

describe("more fix rounds", () => {
  it("reopens a closed run, asks plan or drawing, fixes every pane once, keeps what an image does not fix, and ends after its rounds", () => {
    const s = closed();
    expect(err("sbr_resume", { run_id: s.runId }, USER)).toContain("only more_rounds reopens it");
    expect(err("sbr_resume", { run_id: s.runId, more_rounds: 0 }, USER)).toContain("from 1 to 10");
    expect(reopen(s, 1)).toMatchObject({ applied: true, run: { status: "reviewing", phase: "findings" } });
    expect(run(s.runId)).toMatchObject({ closing: null, outcome: null, extension: { rounds: 1, changes: 0, reviews: 1 } });

    // Nothing is painted before the arbiter said which is wrong.
    timer();
    expect(getRound(s.runId, s.reviewId)!.status).toBe("skipped");
    const me = arb(s);
    const c = ok("sbr_arbiter_next", {}, me).case;
    expect(c).toMatchObject({ kind: "plan", question: expect.stringContaining("Which one is wrong?") });
    const answer = { case_id: c.case_id, evidence: c.evidence, reason: "The manuscript has him at the hatch." };
    expect(err("sbr_arbiter_decide", { ...answer, decision: "drawing" }, me)).toContain("LOOK at pane 2");
    const asked: string[] = [];
    arbitrate(s, (x) => {
      asked.push(x.case_id);
      return x.case_id === "plan:3" ? { decision: "plan", must_change: "Camera of pane 3 at x 4, y 7, yaw -90." } : { decision: "drawing" };
    });
    expect(asked).toEqual(["plan:2", "plan:3"]);

    // The plan is corrected first, by a fresh builder; a turn without a
    // commit is asked to go on.
    const job = run(s.runId).plan_job!;
    expect(job).toMatchObject({ panes: [3], ledger_ids: [byMsg(s, "outside the modelled lens").id] });
    const env = { sessionId: job.session_id };
    expect(s.host.sent.filter((m) => m.session_id === job.session_id)[0].text).toContain("Camera of pane 3 at x 4");
    expect(getRound(s.runId, s.reviewId)!.status).toBe("skipped");
    ok("sbr_env_upsert", { cameras: { "3": { x: 4, y: 7, yawDeg: -90 } } }, env);
    expect(ended(env)).toMatchObject({ nudged: true });
    ok("sbr_env_commit", { summary: "Pane 3 camera" }, env);
    ended(env);
    expect(run(s.runId)).toMatchObject({ plan_job: null, env_rev: 2 });
    expect(getEnv(s.runId, 2)!.cameras["3"].x).toBe(4);
    const change = newest(s);
    expect(change).toMatchObject({ kind: "change", status: "batching" });

    // One ticket per pane; what the plan settles is not drawn.
    const round = getRound(s.runId, s.reviewId)!;
    expect(round).toMatchObject({ status: "working" });
    expect(round.tickets.filter((t) => t.status !== "rejected").map((t) => [t.pane, t.asks.length, !!t.whole])).toEqual([[1, 1, false], [2, 6, true], [5, 1, true]]);
    const brief = () => s.host.sent.filter((m) => m.session_id === round.session_id).map((m) => m.text).join("\n");
    // The batch waits for the images.
    expireWindow(s, change.id);
    expect(newest(s).status).toBe("batching");
    paint(s, s.reviewId);
    expect(brief()).toContain("WHOLE PANE");
    expect(brief()).toContain("-resize 100x80! -quality 90");

    // An accepted image settles its asks but those it does not fix.
    const seam = byMsg(s, "Collar seam").id;
    const a = arb(s);
    const first = ok("sbr_arbiter_next", {}, a).case;
    const id = first.fix_image.ticket;
    for (const x of [{ pane: 1 }, { pane: 1, fix: id }, { pane: 1, guide: id }]) ok("sbr_pane_image", x, a);
    const d = { case_id: first.case_id, evidence: first.evidence, decision: "accept", reason: "The thumb is on the palm side now.", checks: Object.fromEntries(first.fix_image.checks.map((q: any) => [q.key, { ok: true, saw: "five, thumb to the right" }])) };
    expect(err("sbr_arbiter_decide", { ...d, keep: [seam] }, a)).toContain("is not one");
    expect(err("sbr_arbiter_decide", { ...d, keep: [byMsg(s, "Thumb").id] }, a)).toContain("is a reject");
    arbitrate(s, (x) => ({ decision: "accept", ...(x.fix_image.pane === 2 ? { keep: [seam] } : {}) }));
    expect(led(s).filter((e) => e.status === "open").map((e) => e.id).sort()).toEqual([seam, byMsg(s, "outside the modelled lens").id].sort());
    expect(run(s.runId).sb_rev).toBe(4);

    // Images and plan are ONE change review; after it the rounds are used up.
    expireWindow(s, change.id);
    expect(newest(s)).toMatchObject({ id: change.id, status: "running" });
    for (const role of ["anatomy", "geospatial"]) reviewAs(change.id, role, { sessionId: `c1-${role}` });
    expect(run(s.runId).closing!.reason).toContain("all 1 extra fix round");
    // The originators agree or the arbiter decides; then the run ends.
    for (let i = 0; i < 6; i++) for (const id of ["r-a", "r-g"]) ended(id);
    arbitrate(s, () => ({ decision: "open", must_change: "Move it." }));
    const last = newest(s);
    if (last.kind === "final" && last.status === "running") for (const role of ["anatomy", "geospatial"]) reviewAs(last.id, role, { sessionId: `f-${role}` });
    expect(run(s.runId)).toMatchObject({ status: "closed", outcome: "closed_with_open_findings" });
    expect(listReviews(run(s.runId)).length).toBeLessThanOrEqual(reviewBound(run(s.runId)) + 2);
    expect(everySaid(s).flatMap(personWords).filter((w) => !w.includes("not the owner (verbatim)"))).toEqual([]);
  });

  it("goes on after a round that fixed what was open, however much the next review finds that is new", () => {
    // The live run: 106 open before the round, 193 after it, most of them filed for the first time.
    const s = closed();
    reopen(s, 5);
    timer();
    arbitrate(s, () => ({ decision: "drawing" }));
    paint(s, s.reviewId);
    arbitrate(s, () => ({ decision: "accept" }));
    const change = newest(s);
    expireWindow(s, change.id);
    const fresh = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ message: `Fresh problem number ${from + i} of quite another kind`, box: BOX }));
    reviewAs(change.id, "anatomy", { sessionId: "c-a" }, { 1: fresh(7, 0), 2: fresh(7, 10) });
    reviewAs(change.id, "geospatial", { sessionId: "c-g" }, {});
    triage(s, change.id, { sessionId: "fr-2" }, () => ({ status: "open" }));
    ended("fr-2");
    for (let i = 0; i < 6; i++) for (const id of ["r-a", "r-g"]) ended(id);
    arbitrate(s, (x) => (x.kind === "plan" ? { decision: "drawing" } : { decision: "open", must_change: "Move it." }));
    const r = run(s.runId);
    expect(r.extension!.counts).toHaveLength(2);
    expect(r.extension!.counts[1]).toBeGreaterThan(r.extension!.counts[0]);
    expect(r.closing ?? null).toBeNull();
    expect(getRound(s.runId, change.id)?.status).toBe("working");
  });

  it("paints an area once more after a reject, and takes an image that did most of its one ask", () => {
    const s = seedAuto({ fixModel: null, roles: ["anatomy", "character"] });
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" });
    reviewAs(s.reviewId, "character", { sessionId: "r-c" }, { 1: [{ message: "Four bolts on the plain header", severity: "MINOR", box: BOX }] });
    triage(s, s.reviewId, { sessionId: "fr-1" }, () => ({ status: "open" }));
    ended("fr-1");
    const r = run(s.runId);
    putRun({ ...r, settings: { ...r.settings, fix_model: FIX_MODEL } } as any);
    vi.setSystemTime(Date.now() + 60_000);
    reopen(s, 1);
    timer();
    const bolts = byMsg(s, "bolts").id;
    // The first ticket is from before a model was set.
    const ids = () => getRound(s.runId, s.reviewId)!.tickets.slice(1).map((t) => [t.id.replace(/^FX-[^-]+-/, ""), !!t.whole, t.status]);
    expect(ids()).toEqual([["1-2", false, "briefed"]]);
    paint(s, s.reviewId);
    arbitrate(s, () => ({ decision: "reject", reason: "All four bolts are still on the header." }));
    expect(ids()).toEqual([["1-2", false, "rejected"], ["1-2-r2", false, "briefed"]]);
    // The second try is not cut to the box of the finding again.
    const round = getRound(s.runId, s.reviewId)!;
    const told = s.host.sent.filter((m) => m.session_id === round.session_id).map((m) => m.text);
    expect(told[told.length - 1]).toContain("your image is taken WHOLE");
    expect(told[0]).toContain("That is NO conflict");
    paint(s, s.reviewId);
    const me = arb(s);
    const c = ok("sbr_arbiter_next", {}, me).case;
    for (const x of [{ pane: 1 }, { pane: 1, fix: c.fix_image.ticket }]) ok("sbr_pane_image", x, me);
    const d = { case_id: c.case_id, evidence: c.evidence, decision: "accept", keep: [bolts], reason: "Three of the four bolts are gone, one is left." };
    expect(err("sbr_arbiter_decide", d, me)).toContain("partly: true");
    ok("sbr_arbiter_decide", { ...d, partly: true }, me);
    expect(ids()[1]).toEqual(["1-2-r2", false, "accepted"]);
    expect(getLedgerEntry(s.runId, bolts)).toMatchObject({ status: "open" });
  });

  it("stops after a round that hardly helped", () => {
    const s = closed();
    reopen(s, 5);
    timer();
    arbitrate(s, () => ({ decision: "drawing" }));
    paint(s, s.reviewId);
    // Every image is rejected but one, and that one fixes one ask.
    const stud = byMsg(s, "Ear stud").id;
    arbitrate(s, (x) => (x.fix_image.pane === 2 ? { decision: "accept", keep: x.fix_image.asks.map((k: any) => k.ledger_id).filter((id: string) => id !== stud) } : { decision: "reject" }));
    // Each rejected one is painted once more, and rejected again.
    paint(s, s.reviewId);
    arbitrate(s, () => ({ decision: "reject" }));
    const change = newest(s);
    expireWindow(s, change.id);
    // The reviewers see as many problems as before; the one that was fixed did
    // not count then either.
    const now = run(s.runId);
    putRun({ ...now, extension: { ...now.extension!, counts: [8] } });
    reviewAs(change.id, "anatomy", { sessionId: "c-a" }, { 2: ["Collar seam", "Boot strap", "Belt buckle", "Hair length"].map((m) => ({ message: `${m} is wrong`, box: BOX })), 1: [{ message: "Nail is missing", box: BOX }] });
    reviewAs(change.id, "geospatial", { sessionId: "c-g" }, { 2: [{ message: "Hatch is behind the camera here", box: BOX }], 3: [{ message: "Alex stands outside the modelled lens", box: BOX }] });
    triage(s, change.id, { sessionId: "fr-2" }, () => ({ status: "open" }));
    ended("fr-2");
    for (let i = 0; i < 6; i++) for (const id of ["r-a", "r-g"]) ended(id);
    arbitrate(s, (x) => (x.kind === "plan" ? { decision: "drawing" } : { decision: "open", must_change: "Move it." }));
    expect(run(s.runId).closing?.reason ?? "").toContain("hardly helped: 8 findings were open before it, and 8 of those");
  });

  it("goes on without the correction when the plan's builder gives up", () => {
    const s = closed();
    reopen(s, 2);
    timer();
    arbitrate(s, () => ({ decision: "plan", must_change: "Move the camera to x 4." }));
    const sid = run(s.runId).plan_job!.session_id;
    let last: any;
    for (let i = 0; i < 6 && run(s.runId).plan_job; i++) last = ended(sid);
    expect(last).toMatchObject({ given_up: true });
    expect(getRound(s.runId, s.reviewId)).toMatchObject({ status: "working" });
  });

  it("no other review starts before the round got to its fixes, and what the arbiter decided is not asked again on an unchanged pane", () => {
    const s = closed();
    reopen(s, 5);
    timer();
    // A discussion's change was waiting for its review all along.
    const waiting = ok("sbr_submit_change", { summary: "Camera of pane 6", panes: [6] }).review.id;
    expireWindow(s, waiting);
    arbitrate(s, () => ({ decision: "drawing" }));
    timer();
    expect(getRound(s.runId, s.reviewId)).toMatchObject({ status: "working" });
    expect(getReview(s.runId, waiting)!.status).toBe("batching");

    // The live run on 1.11.2: that review ran first, and the decisions stayed
    // with the one before it, without a key.
    const t = closed();
    reopen(t, 5);
    timer();
    arbitrate(t, () => ({ decision: "drawing" }));
    const key = `arbiter/${t.runId}:sides:${t.reviewId}`;
    const sides = t.host.docs[key] as any;
    for (const r of Object.values(sides.rows) as any[]) delete r.key;
    const first = getReview(t.runId, t.reviewId)!;
    putReview({ ...first, env_rev: 1 });
    putReview({ ...first, id: "rvnext", kind: "change", env_rev: 1, label: "Change review 1" });
    const r = run(t.runId);
    putRun({ ...r, review_ids: [...r.review_ids, "rvnext"], extension: { ...r.extension!, routed: [], counts: [] } });
    expect(planCases(run(t.runId))).toEqual([]);
    // A pane whose camera moved since is asked about again, and no other.
    putEnv({ ...getEnv(t.runId, 1)!, env_rev: 2, cameras: { "3": { ...getEnv(t.runId, 1)!.cameras["3"], x: 5 } } });
    putRun({ ...run(t.runId), env_rev: 2 });
    expect(planCases(run(t.runId)).map((c) => c.pane)).toEqual([3]);
  });

  it("a finding not filed again counts as fixed only where something changed since it was last looked at", () => {
    const s = closed();
    const at = getReview(s.runId, s.reviewId)!;
    putReview({ ...at, env_rev: 1 });
    const later = { ...at, id: "rvlater", kind: "change" as const, env_rev: 1, change_ids: [] };
    const e = byMsg(s, "Alex stands outside");
    const here = () => run(s.runId);
    expect(unchangedSince(here(), later)(e)).toBe(true);
    // The pane next to it was redrawn.
    const doc = s.host.docs[`panes/${s.runId}:1`] as any;
    s.host.docs[`panes/${s.runId}:2`] = { ...doc, sb_rev: 2, items: doc.items.map((p: any) => (p.index === 4 ? { ...p, image: "other" } : p)) };
    // 1.19.2: that says nothing about a finding on the set of THIS pane.
    expect(unchangedSince(here(), { ...later, sb_rev: 2 })(e)).toBe(true);
    expect(unchangedSince(here(), { ...later, sb_rev: 2 })(byMsg(s, "Thumb"))).toBe(true);
    // The live run's S1-07: the panes beside it got new images, and the change
    // named it; its own drawing is the one the thumb was found on.
    s.host.docs[`changes/${s.runId}:chx`] = { id: "chx", panes: [0, 1, 2], env_touched: false };
    s.host.docs[`panes/${s.runId}:3`] = { ...doc, sb_rev: 3, items: doc.items.map((p: any) => (p.index === 0 || p.index === 2 ? { ...p, image: "other" } : p)) };
    expect(unchangedSince(here(), { ...later, sb_rev: 3, change_ids: ["chx"] })(byMsg(s, "Thumb"))).toBe(true);
    s.host.docs[`panes/${s.runId}:4`] = { ...doc, sb_rev: 4, items: doc.items.map((p: any) => (p.index === 1 ? { ...p, image: "other" } : p)) };
    expect(unchangedSince(here(), { ...later, sb_rev: 4, change_ids: ["chx"] })(byMsg(s, "Thumb"))).toBe(false);
    // Its camera moved.
    putEnv({ ...getEnv(s.runId, 1)!, env_rev: 2, cameras: { "3": { ...getEnv(s.runId, 1)!.cameras["3"], yawDeg: 90 } } });
    expect(unchangedSince(here(), { ...later, env_rev: 2 })(e)).toBe(false);
    // The owner's own flow asks as before.
    const r = here();
    expect(unchangedSince({ ...r, settings: { ...r.settings, autonomous: false } }, later)(e)).toBe(false);
  });

  it("a resume leaves the unpainted tickets of an older round alone: a newer review has looked since", () => {
    const s = closed();
    reopen(s, 1);
    timer();
    arbitrate(s, () => ({ decision: "drawing" }));
    const old = getRound(s.runId, s.reviewId)!;
    const waiting = old.tickets.filter((t) => t.status === "queued" || t.status === "briefed").length;
    expect(waiting).toBeGreaterThan(1);
    // The live run: 42 tickets of 25 December would have been painted first.
    const first = getReview(s.runId, s.reviewId)!;
    putReview({ ...first, id: "rvnewer", kind: "change", label: "Final review", status: "done" });
    const r = run(s.runId);
    putRun({ ...r, status: "closed", open_findings: 5, review_ids: [...r.review_ids, "rvnewer"], active_review_id: "rvnewer" });
    const dry = ok("sbr_resume", { run_id: s.runId, more_rounds: 1 }, USER);
    expect(dry.would_change.sessions.map((x: any) => x.role)).not.toContain("fix_desk");
    const before = s.host.sent.length;
    ok("sbr_resume", { run_id: s.runId, more_rounds: 1, dry_run: false, confirm: dry.confirm }, USER);
    expect(s.host.sent.slice(before).filter((m) => m.session_id === old.session_id)).toEqual([]);
    const now = getRound(s.runId, s.reviewId)!;
    expect(now.status).toBe("done");
    expect(now.tickets.filter((t) => t.status === "rejected" && t.decided?.note.startsWith("never painted"))).toHaveLength(waiting);
  });

  it("what was said not to be fixed on a drawing is not asked again until that drawing changes", () => {
    const s = closed();
    putRun({ ...run(s.runId), status: "reviewing", env_rev: 1 });
    const at = getReview(s.runId, s.reviewId)!;
    putReview({ ...at, env_rev: 1 });
    const geo = byMsg(s, "Alex stands outside").id;
    const thumb = byMsg(s, "Thumb").id;
    for (const id of [geo, thumb]) arbiterApply(run(s.runId), id, "open", "arb-1", "It still shows in this very drawing.", "Change it");
    // Everything around them changed: the panes beside them, and the set.
    const doc = s.host.docs[`panes/${s.runId}:1`] as any;
    const redraw = (rev: number, panes: number[]) => void (s.host.docs[`panes/${s.runId}:${rev}`] = { ...doc, sb_rev: rev, items: doc.items.map((p: any) => (panes.includes(p.index) ? { ...p, image: `new-${rev}` } : p)) });
    redraw(2, [0, 2, 4]);
    const env = getEnv(s.runId, 1)!;
    putEnv({ ...env, env_rev: 2, items: [...env.items, { ...env.items[0], id: "NEW" }] });
    const later = { ...at, id: "rvlater", kind: "change" as const, sb_rev: 2, env_rev: 2, change_ids: [] };
    const same = (review: any, id: string) => unchangedSince(run(s.runId), review)(ledgerLite(s.runId).find((e) => e.id === id)!);
    expect([same(later, geo), same(later, thumb)]).toEqual([true, true]);
    // Its own drawing changed: asked.
    redraw(3, [1, 3]);
    expect([same({ ...later, sb_rev: 3 }, geo), same({ ...later, sb_rev: 3 }, thumb)]).toEqual([false, false]);
    // Its camera moved: a finding measured against the plan is asked, a thumb is not.
    putEnv({ ...env, env_rev: 3, cameras: { "3": { ...env.cameras["3"], yawDeg: 90 }, "1": { ...env.cameras["3"] } } });
    expect([same({ ...later, env_rev: 3 }, geo), same({ ...later, env_rev: 3 }, thumb)]).toEqual([false, true]);
    // Said to be fixed after all, on its new drawing (an anatomy finding is
    // never called fixed on the one it was found on): nothing is held against
    // it any more.
    putRun({ ...run(s.runId), sb_rev: 3 });
    arbiterApply(run(s.runId), thumb, "fixed", "arb-1", "The thumb is right now.", null);
    expect(getLedgerEntry(s.runId, thumb)!.refused).toBeNull();
    // A finding that compares panes is asked when the other one changed.
    expect(["Jacket is shorter than in the previous pane", "Rail height differs from S9-12", "Continuity: hair is loose"].map((m) => comparesPanes(m, "S9-13"))).toEqual([true, true, true]);
    expect(["The rail in S9-13 is too low", "Six fingers on the left hand"].map((m) => comparesPanes(m, "S9-13"))).toEqual([false, false]);
  });

  it("a reviewer asked about a finding after its review sees the pane as it is now, and which file that is", () => {
    const s = closed();
    reopen(s, 1);
    timer();
    arbitrate(s, () => ({ decision: "drawing" }));
    paint(s, s.reviewId);
    arbitrate(s, () => ({ decision: "accept" }));
    const seen = ok("sbr_pane_image", { pane: 1 }, { sessionId: "r-a" });
    expect(seen).toMatchObject({ sb_rev: run(s.runId).sb_rev, file: expect.stringContaining("/fixes/") });
    expect(seen.sb_rev).toBeGreaterThan(1);
  });
  it("makes one ticket per pane for a run larger than the live one, in bounded reads and documents", () => {
    const host = runHost(closedRun(bigDocs(2)) as Record<string, unknown>);
    setHandlers(host.handlers);
    // Every reviewer's findings at once: the most one round can carry.
    putRun({ ...run(BIG_ID), settings: { ...run(BIG_ID).settings, core_first: false } } as any);
    expect(ledgerLite(BIG_ID)).toHaveLength(2260);
    vi.setSystemTime(Date.now() + 1000);
    hostCalls.length = 0;
    expect(post("/resume", { id: BIG_ID, more_rounds: 5 }).status).toBe(200);
    const reads = hostCalls.filter((c) => c.name === "peckboard_store_get").length;
    // Once a round; the first read here builds the digests too. Its time and
    // memory on the real host: scripts/verify-scale.mjs <info> 2 rounds.
    expect(reads, `${reads} reads`).toBeLessThan(10_000);
    const round = getRound(BIG_ID, "rvbig3")!;
    expect(round.status).toBe("working");
    expect(round.tickets).toHaveLength(115);
    expect(new Set(round.tickets.map((t) => t.pane)).size).toBe(115);
    expect(round.tickets.every((t) => t.whole && t.asks.length >= 19)).toBe(true);
    expect(round.tickets.flatMap((t) => t.asks).length).toBe(2260);
    for (const [k, v] of Object.entries(host.docs)) if (k.startsWith("fixdesk/")) expect(JSON.stringify(v).length, k).toBeLessThan(150_000);
    expect(host.sent.find((m) => m.session_id === round.session_id)!.text.length).toBeLessThan(20_000);
  }, 120000);
});
