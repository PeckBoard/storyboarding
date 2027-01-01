// Target pictures (src/target.ts; docs/WRITER.md, Target Pictures): before a
// fix round paints, the reviewers with findings on a pane and the scale
// reviewer agree on one picture of what its next image must show. The plugin
// draws it from the set plan; nobody generates an image for it.

import { inflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetChecks } from "../src/autopilot";
import { getRound, ticketBrief } from "../src/fixdesk";
import { ledgerLite } from "../src/records";
import { drawSetMock } from "../src/setMock";
import { sideText, wrongWay } from "../src/guides";
import { seenPanes } from "../src/signoff";
import { getChange, getEnv, getPanes, getReview, putChange, putDoc, putEnv, putRun, putShotPlan } from "../src/store";
import { buildPaneTickets, decidedSince } from "../src/rounds";
import { ORC } from "./seed";
import { TARGET_LIMITS, getTarget } from "../src/target";
import { type EnvModel, REVIEWER_ROLES, emptyEnv } from "../src/types";
import { type Auto, BOX, FIX_MODEL, USER, arb, arbitrate, ended, err, expireWindow, get, ok, png, post, reviewAs, run, seedAuto, timer, triage } from "./autoSeed";

function size(b64: string): [number, number] {
  const b = Buffer.from(b64, "base64");
  expect(b.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  inflateSync(b.subarray(b.indexOf("IDAT") + 4, b.indexOf("IEND") - 8));
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

/// The galley of the live run, with a low locker beside the oven.
function galley(runId: string): EnvModel {
  const item = (id: string, name: string, x: number, y: number, w: number, d: number, h: number) => ({ id, name, room: "GALLEY", x, y, w, d, h, rotationDeg: 0, source: "S7", provisional: true, positionsByPane: null });
  return {
    ...emptyEnv(runId, 1, "2026-12-24T00:00:00.000Z"),
    committed: true,
    rooms: [{ id: "GALLEY", name: "Galley", x: 14, y: -17, w: 8, h: 8, level: 0 }],
    walls: [
      { id: "W21", x1: 14, y1: -9, x2: 14, y2: -17, height: 3.4 },
      { id: "W22", x1: 14, y1: -17, x2: 22, y2: -17, height: 3.4 },
      { id: "W23", x1: 22, y1: -17, x2: 22, y2: -9, height: 3.4 },
    ],
    items: [item("TABLES", "West table, first of two", 15.8, -14.2, 1.15, 3.8, 0.76), item("OVEN", "Displaced dusty electric oven", 18.8, -13.8, 0.8, 0.7, 0.62), item("CRATE", "Supply crate", 17.6, -14.6, 0.6, 0.6, 0.9)],
    characters: [{ id: "ALEX", name: "Alex", heightM: 1.68, colour: "#61B6E4" }],
    positions: { "3": { ALEX: { x: 18, y: -11.85, facingDeg: 298 } } },
    cameras: { "3": { x: 20.6, y: -10.6, z: 1.25, yawDeg: 220, pitchDeg: -8, fovDeg: 61, aspect: 1.778 } },
  } as EnvModel;
}

beforeEach(() => {
  forgetChecks();
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
});
afterEach(() => void vi.useRealTimers());

/// The reviewers of the review itself.
const OLD_A = { sessionId: "r-a" };
const OLD_E = { sessionId: "r-e" };

/// A closed run with a wrong hand and a wrong set on pane 3, and a set plan.
function closed(settings: Record<string, unknown> = {}): Auto {
  const s = seedAuto({ fixModel: null, roles: ["anatomy", "environment"], settings });
  reviewAs(s.reviewId, "anatomy", OLD_A, { 3: [{ message: "Six fingers", box: BOX }] });
  reviewAs(s.reviewId, "environment", OLD_E, { 3: [{ message: "RESTAGE: Oven is on the wrong side" }] });
  triage(s, s.reviewId, { sessionId: "fr-1" }, () => ({ status: "open" }));
  ended("fr-1");
  expect(run(s.runId).status).toBe("closed");
  putEnv(galley(s.runId));
  // No object needs a sheet here (objects.test.ts).
  putDoc("objects", s.runId, { rows: [], skipped: ["TABLES", "OVEN", "CRATE"], fresh: [] });
  const r = run(s.runId);
  putRun({ ...r, env_rev: 1, converter: "ffmpeg", settings: { ...r.settings, fix_model: FIX_MODEL } } as any);
  vi.setSystemTime(Date.now() + 60_000);
  return s;
}

function resume(s: Auto, args: Record<string, unknown>): any {
  const dry = ok("sbr_resume", { run_id: s.runId, ...args }, USER);
  return { dry, done: ok("sbr_resume", { run_id: s.runId, ...args, dry_run: false, confirm: dry.confirm }, USER) };
}

const POINTS = "- Oven right of Alex, in front of the counter.\n- One table behind her.";

/// Resume with target pictures and get past the arbiter's plan-or-drawing case.
function begin(s: Auto): NonNullable<ReturnType<typeof run>["target_job"]> {
  resume(s, { more_rounds: 2, trial_panes: [3], targets: true });
  timer();
  arbitrate(s, () => ({ decision: "drawing", must_change: POINTS }));
  timer();
  return run(s.runId).target_job!;
}

const STANDS = {
  name: "Alex",
  joints: { pelvis: [0.29, 0.55], neck: [0.29, 0.27], head: [0.29, 0.18], r_shoulder: [0.24, 0.29], r_elbow: [0.23, 0.44], r_wrist: [0.235, 0.58], l_shoulder: [0.34, 0.29], l_elbow: [0.35, 0.44], l_wrist: [0.345, 0.58], r_hip: [0.265, 0.56], r_knee: [0.262, 0.78], r_ankle: [0.265, 1.0], l_hip: [0.315, 0.56], l_knee: [0.318, 0.78], l_ankle: [0.315, 1.0] },
  parts: ["head", "torso", "r_arm", "l_arm", "r_leg", "l_leg"],
};

const desk = (s: Auto) => {
  const round = getRound(s.runId, s.reviewId)!;
  return { round, sid: { sessionId: round.session_id! }, t: round.tickets.find((x) => x.id === round.current)! };
};
/// Is the fix desk at work on this review?
const painting = (s: Auto) => getRound(s.runId, s.reviewId)?.status === "working";
const said = (s: Auto, sid: string) => s.host.sent.filter((m) => m.session_id === sid).map((m) => m.text);

describe("signing a new image off", () => {
  /// A round with one whole-pane ticket on pane 3, and the images handed in for it.
  function round(): { s: Auto; hand: (salt: string) => any; as: (role: string) => { sessionId: string }; lookAt: (t: any, role: string) => void; image: () => string | null } {
    const s = closed({ sign_off: true });
    begin(s);
    vi.setSystemTime(Date.now() + TARGET_LIMITS.passMs + 1000);
    timer();
    // A trial pauses at its end; this is a round like any other.
    const r = run(s.runId);
    putRun({ ...r, trial: null, extension: { ...r.extension!, routed: [s.reviewId] } } as any);
    const hand = (salt: string) => {
      const { t, sid } = desk(s);
      ok("sbr_pose", { ticket_id: t.id, figures: [STANDS] }, sid);
      const path = `.storyboards/${s.runId}/fixes/${t.id}.png`;
      s.host.files[path] = png(100, 80, salt);
      ok("sbr_fix_proposed", { ticket_id: t.id, path }, sid);
      ended(sid);
      timer();
      return t;
    };
    const as = (role: string) => ({ sessionId: run(s.runId).sign_job!.sessions[role].sid });
    const lookAt = (t: any, role: string) => {
      for (const x of [{ pane: 3 }, { pane: 3, fix: t.id }, { pane: 3, guide: t.id }]) ok("sbr_pane_image", x, as(role));
    };
    return { s, hand, as, lookAt, image: () => getPanes(s.runId, run(s.runId).sb_rev)[3].image };
  }
  const SAW = "Alex stands before the counter with five fingers on each hand.";
  const statusOf = (s: Auto, m: string) => ledgerLite(s.runId).find((e) => e.message.includes(m))!.status;

  it("puts an image in only when everybody who had something wrong with the pane agrees, without the arbiter", () => {
    const { s, hand, as, lookAt, image } = round();
    const old = image();
    const one = hand("one");
    expect(Object.keys(run(s.runId).sign_job!.sessions).sort()).toEqual(["anatomy", "environment"]);
    expect(said(s, as("anatomy").sessionId).pop()).toContain(one.id);
    const list = ok("sbr_signoff", {}, as("environment"));
    expect(list).toMatchObject({ waiting: 1, images: [{ ticket_id: one.id, also_asked: ["Anatomy"], expected: expect.any(String) }] });
    expect(err("sbr_signoff", { ticket_id: one.id, ok: true, saw: SAW }, as("anatomy"))).toContain("LOOK first");
    expect(err("sbr_signoff", { ticket_id: one.id, ok: true, saw: SAW }, OLD_A)).toContain("was not asked");
    lookAt(one, "anatomy");
    lookAt(one, "environment");
    expect(err("sbr_signoff", { ticket_id: one.id, ok: true, saw: SAW, left: "a thumb" }, as("anatomy"))).toContain("never small");
    expect(err("sbr_signoff", { ticket_id: one.id, ok: false, saw: SAW }, as("anatomy"))).toContain("change is required");
    // One is content: nothing goes in yet. The other is not: painted again from what it named.
    expect(ok("sbr_signoff", { ticket_id: one.id, ok: true, saw: SAW }, as("environment"))).toMatchObject({ image: "waits for Anatomy" });
    expect(image()).toBe(old);
    expect(err("sbr_signoff", { ticket_id: one.id, ok: true, saw: SAW }, as("environment"))).toContain("answered already");
    expect(ok("sbr_signoff", { ticket_id: one.id, ok: false, saw: SAW, change: "POSE: both arms in front of the body, not behind it." }, as("anatomy"))).toMatchObject({ image: "painted again" });
    expect(image()).toBe(old);
    ended(as("anatomy"));
    ended(as("environment"));
    expect(desk(s).t).toMatchObject({ again: "POSE: both arms in front of the body, not behind it." });

    // The second image: both agree, the environment reviewer keeps its own finding open.
    const two = hand("two");
    expect(two.id).not.toBe(one.id);
    lookAt(two, "anatomy");
    lookAt(two, "environment");
    const oven = ledgerLite(s.runId).find((e) => e.message.includes("Oven is on"))!.id;
    expect(err("sbr_signoff", { ticket_id: two.id, ok: true, saw: SAW, still: [oven] }, as("anatomy"))).toContain("your own findings");
    ok("sbr_signoff", { ticket_id: two.id, ok: true, saw: SAW }, as("anatomy"));
    expect(ok("sbr_signoff", { ticket_id: two.id, ok: true, saw: "Far better; the oven is still a little too far left.", still: [oven] }, as("environment"))).toMatchObject({ image: "accepted: everybody who was asked agrees" });
    expect(image()).not.toBe(old);
    expect([statusOf(s, "Six fingers"), statusOf(s, "Oven is on")]).toEqual(["fixed", "open"]);
    const e = ledgerLite(s.runId).find((x) => x.message.includes("Six fingers"))!;
    expect(e.settled).toMatchObject({ kind: "agree" });

    // The next review does not have them look at that very image again.
    ended(as("anatomy"));
    ended(as("environment"));
    vi.setSystemTime(Date.now() + 120_000);
    timer();
    const ids = run(s.runId).review_ids!;
    if (getReview(s.runId, ids[ids.length - 1])!.status === "batching") expireWindow(s, ids[ids.length - 1]);
    const next = getReview(s.runId, ids[ids.length - 1])!;
    expect(next.status).toBe("running");
    expect(next).toMatchObject({ kind: "change", scope: expect.arrayContaining([3]) });
    expect(next.roles.anatomy.signed).toEqual([3]);
    expect(next.roles.environment.signed).toEqual([3]);
    expect(next.roles.scale?.signed).toBeUndefined();
    // The panes beside it are new to nobody but for this image: looked at again.
    expect(next.roles.anatomy.panes["2"]).toBe("pending");

    // A plan change for pane 5 alone stops this review; what was looked at stays looked at.
    const RA = { sessionId: "r-a2" };
    ok("sbr_brief", { review_id: next.id, role: "anatomy" }, RA);
    ok("sbr_pane_start", { pane: 2 }, RA);
    ok("sbr_pane_done", { pane: 2, result: "clear" }, RA);
    ok("sbr_submit_change", { summary: "Pane 4 looked at again.", panes: [4] }, ORC);
    const ids2 = run(s.runId).review_ids!;
    expect(getReview(s.runId, next.id)!.status).toBe("superseded");
    expireWindow(s, ids2[ids2.length - 1]);
    const third = getReview(s.runId, ids2[ids2.length - 1])!;
    expect(third.status).toBe("running");
    expect(third.scope).toEqual(expect.arrayContaining([2, 3, 4]));
    expect(third.roles.anatomy.signed).toEqual([2, 3]);
    expect(third.roles.anatomy.panes["4"]).toBe("pending");
    expect(third.roles.environment.panes["2"]).toBe("pending");
    expect(s.host.sent.some((m) => m.text.includes("do not resume or replace them"))).toBe(true);
    // The patch of a thread lists panes it did not change: that alone is no reason to look again.
    const c = getChange(s.runId, third.change_ids[0])!;
    expect(seenPanes(run(s.runId), { ...third, change_ids: [] }, "anatomy")).toContain(2);
    putChange({ ...c, panes: [2, 4] });
    expect(seenPanes(run(s.runId), third, "anatomy")).not.toContain(2);
    putChange({ ...c, panes: [2, 4], thread_id: "T-1", env_touched: true });
    expect(seenPanes(run(s.runId), third, "anatomy")).toContain(2);
    // Not looking again is no word that the oven is fixed.
    expect(statusOf(s, "Oven is on")).toBe("open");
  });

  it("goes to the arbiter when somebody stays silent, and never waits for ever", () => {
    const { s, hand, as, lookAt } = round();
    const t = hand("one");
    lookAt(t, "environment");
    ok("sbr_signoff", { ticket_id: t.id, ok: true, saw: SAW }, as("environment"));
    ended(as("environment"));
    const first = as("anatomy").sessionId;
    ended(first);
    expect(as("anatomy").sessionId).toBe(first);
    ended(first);
    const second = as("anatomy").sessionId;
    expect(second).not.toBe(first);
    ended(second);
    ended(second);
    timer();
    expect(ok("sbr_arbiter_next", {}, arb(s)).case).toMatchObject({ kind: "fix_image", fix_image: { ticket: t.id } });
  });
});

describe("the way a figure faces", () => {
  it("says which arm is toward us, standing and lying", () => {
    const at = (facingDeg: number, posture?: any) => ({ x: 0, y: 0, facingDeg, posture });
    const south = { x: 0, y: 3 };
    // Facing east, seen from the south: the right arm is near.
    expect(sideText(at(0), south)).toContain("the near arm is the RIGHT one");
    expect(sideText(at(180), south)).toContain("the near arm is the LEFT one");
    expect(sideText(at(90), south)).toContain("seen from the front: their own RIGHT arm is on the LEFT");
    expect(sideText(at(270), south)).toContain("seen from behind: their own RIGHT arm is on the RIGHT");
    // S1-04: on the back, head to the right of the picture: the left arm is near.
    expect(sideText(at(0, "lying"), south)).toBe("lying: on the back their own LEFT side is toward us; chest down their own RIGHT side");
  });

  it("is the set plan's: from behind is refused where the plan has the front", () => {
    const at = (rx: number, lx: number) => ({ joints: { r_shoulder: [rx, 0.3], l_shoulder: [lx, 0.3], neck: [0.5, 0.28], pelvis: [0.5, 0.6] } }) as any;
    // S9-07: Alex faces 70, the camera looks to 288.
    expect(wrongWay(at(0.4, 0.6), 70, 288)).toBeNull();
    expect(wrongWay(at(0.6, 0.4), 70, 288)).toContain("posed from behind");
    expect(wrongWay(at(0.4, 0.6), 280, 288)).toContain("posed from the front");
    expect(wrongWay(at(0.6, 0.4), 15, 288)).toBeNull();
  });

  it("is waited for while the anatomy reviewer is at work, longer than the others", () => {
    const s = closed();
    const job = begin(s);
    const RA = { sessionId: job.sessions.anatomy };
    for (const role of ["environment", "scale"]) {
      ok("sbr_target", { pane: 3 }, { sessionId: job.sessions[role] });
      ok("sbr_target", { pane: 3, agree: true }, { sessionId: job.sessions[role] });
    }
    ok("sbr_target", { pane: 3 }, RA);
    vi.setSystemTime(Date.now() + TARGET_LIMITS.passMs + 1000);
    timer();
    expect(run(s.runId).target_job).toMatchObject({ pass: 1 });
    expect(getTarget(s.runId, 3)!.settled).toBeNull();
    ok("sbr_target", { pane: 3, change: { why: "Alex stands.", figures: [STANDS] } }, RA);
    timer();
    expect(run(s.runId).target_job).toMatchObject({ pass: 2 });
    // Not for ever.
    const late = closed();
    const LA = { sessionId: begin(late).sessions.anatomy };
    ok("sbr_target", { pane: 3 }, LA);
    vi.setSystemTime(Date.now() + TARGET_LIMITS.poseMs + 1000);
    timer();
    expect(run(late.runId).target_job ?? null).toBeNull();
  });

  it("is posed before the anatomy reviewer can agree to a target picture", () => {
    const s = closed();
    const RA = { sessionId: begin(s).sessions.anatomy };
    ok("sbr_target", { pane: 3 }, RA);
    expect(err("sbr_target", { pane: 3, agree: true }, RA)).toContain("yours to pose before you agree");
    ok("sbr_target", { pane: 3, change: { why: "Alex stands.", figures: [STANDS] } }, RA);
    ok("sbr_target", { pane: 3, agree: true }, RA);
  });
});

describe("the scale reviewer", () => {
  it("is a reviewer role with a brief and a report of its own", () => {
    expect(REVIEWER_ROLES).toContain("scale");
    const s = seedAuto({ roles: ["scale"] });
    const brief = ok("sbr_brief", { review_id: s.reviewId, role: "scale" }, { sessionId: "r-s" });
    expect(brief.instructions).toContain("sbr_measure({ pane, marks: [{ id, box }] })");
    expect(brief.instructions).toContain("More than 15% off against each other is a finding");
    ok("sbr_pane_start", { pane: 0 }, { sessionId: "r-s" });
    expect(err("sbr_report", { data: { measures: [{ pane: 0 }] } }, { sessionId: "r-s" })).toContain("id");
  });

  it("measures what is drawn against the set plan, pair by pair", () => {
    const s = closed();
    const env = galley(s.runId);
    const plan = drawSetMock(env, 3, env.cameras["3"], env.positions["3"]).extents;
    const box = (id: string, tall = 1): number[] => {
      const [x0, y0, x1, y1] = plan[id];
      return [x0, y1 - (y1 - y0) * tall, x1 - x0, (y1 - y0) * tall];
    };
    for (const id of ["OVEN", "CRATE"]) expect(plan[id].every((v) => v > 0.01 && v < 0.99), `${id} is cut by the frame: ${plan[id]}`).toBe(true);
    // As the plan has them: nothing is off.
    const same = ok("sbr_measure", { run_id: s.runId, pane: 3, marks: [{ id: "oven", box: box("OVEN") }, { id: "CRATE", box: box("CRATE") }] }, USER);
    expect(same).toMatchObject({ off: [], pairs: [{ a: "OVEN", b: "CRATE", height_off_pct: 0, width_off_pct: 0 }] });
    expect(size(same._image_base64)).toEqual([800, 450]);
    // The oven drawn 40% too tall beside the crate.
    const tall = ok("sbr_measure", { run_id: s.runId, pane: 3, marks: [{ id: "OVEN", box: box("OVEN", 1.4) }, { id: "CRATE", box: box("CRATE") }] }, USER);
    expect(tall.off).toEqual([expect.stringMatching(/^OVEN is drawn 40% too tall against CRATE \(height ratio/)]);
    expect(tall.things[0]).toMatchObject({ id: "OVEN", height_off_pct: 40, width_off_pct: 0, cut_by_frame: false });
    expect(tall.next).toContain("sbr_finding");
    // A thing cut by the frame proves nothing; an unknown one is named.
    const edge = ok("sbr_measure", { run_id: s.runId, pane: 3, marks: [{ id: "OVEN", box: [0, 0.2, 0.3, 0.6] }, { id: "CRATE", box: box("CRATE") }] }, USER);
    expect(edge).toMatchObject({ off: [], pairs: [{ unsure: expect.any(String) }] });
    expect(err("sbr_measure", { run_id: s.runId, pane: 3, marks: [{ id: "SOFA", box: BOX }] }, USER)).toContain("In view: ");
    expect(err("sbr_measure", { run_id: s.runId, pane: 3, marks: [] }, USER)).toContain("1 to 8 things");
  });
});

describe("the target picture of a pane", () => {
  it("is asked for with more rounds only, and needs a set plan", () => {
    const s = closed();
    expect(err("sbr_resume", { run_id: s.runId, targets: true }, USER)).toContain("targets needs more_rounds");
    const { dry } = resume(s, { more_rounds: 2, trial_panes: [3], targets: true });
    expect(dry).toMatchObject({ would_change: { targets: true }, notes: expect.stringContaining("TARGET PICTURES") });
    const r = run(s.runId);
    expect(r.extension).toMatchObject({ targets: true });
    expect(r.settings.roles).toEqual(["anatomy", "environment", "scale", "objects"]);
    expect(r.settings.models.scale).toBeTruthy();
    const bare = closed();
    putRun({ ...run(bare.runId), env_rev: 0 } as any);
    expect(err("sbr_resume", { run_id: bare.runId, more_rounds: 1, targets: true }, USER)).toContain("has no set plan");
  });

  it("is agreed on by the reviewers of the pane and the scale reviewer before the fix desk paints from it", () => {
    const s = closed();
    const job = begin(s);
    expect(job).toMatchObject({ pass: 1, panes: [3] });
    // Fresh sessions, the scale reviewer's too: one from before an update would not know the tools.
    expect(Object.keys(job.sessions).sort()).toEqual(["anatomy", "environment", "scale"]);
    const SC = { sessionId: job.sessions.scale };
    const RA = { sessionId: job.sessions.anatomy };
    const RE = { sessionId: job.sessions.environment };
    expect(new Set([RA.sessionId, RE.sessionId, SC.sessionId, "r-a", "r-e"]).size).toBe(5);
    expect(s.host.sessions.filter((x) => String(x.input.name).startsWith("Storyboard target · ")).map((x) => String(x.input.name).split(":")[0])).toEqual(["Storyboard target · Anatomy", "Storyboard target · Environment", "Storyboard target · Scale"]);
    for (const sid of [RA.sessionId, RE.sessionId, SC.sessionId]) expect(said(s, sid).pop()).toContain("agree on ONE TARGET PICTURE per pane");
    expect(err("sbr_target", { pane: 3, agree: true }, OLD_E)).toContain("another session answers for the environment reviewer now");
    expect(said(s, SC.sessionId).pop()).toContain("As the scale reviewer");
    // Nothing is painted while they agree.
    expect(painting(s)).toBe(false);
    timer();
    expect(painting(s)).toBe(false);

    // The first version: the set plan, with the arbiter's points.
    expect(err("sbr_target", { pane: 3, agree: true }, RE)).toContain("LOOK at version 1 first");
    const one = ok("sbr_target", { pane: 3 }, SC);
    expect(one).toMatchObject({ version: 1, newest: 1, points: ["Oven right of Alex, in front of the counter.", "One table behind her."], figures: [], settled: null, agreed: { Anatomy: null, Environment: null, Scale: null } });
    expect(one.findings.map((f: any) => f.message)).toEqual(expect.arrayContaining(["Six fingers", "RESTAGE: Oven is on the wrong side"]));
    expect(one.left_to_right.map((o: any) => o.id)).toContain("OVEN");
    expect(size(one._image_base64)).toEqual([800, 450]);

    // The scale reviewer adds what it measured; a change is a new version.
    expect(err("sbr_target", { pane: 3, change: { why: "Nothing." } }, SC)).toContain("gives points, figures or absent");
    expect(err("sbr_target", { pane: 3, change: { why: "Too many.", points: Array.from({ length: 9 }, (_, i) => `Point ${i}`) } }, SC)).toContain("at most 8");
    const two = ok("sbr_target", { pane: 3, change: { why: "The oven is drawn 40% too tall beside the crate.", points: [...one.points, "Oven top below the crate's top, as the plan has it."] } }, SC);
    expect(two).toMatchObject({ version: 2, agreed: { Scale: 2 } });
    // The anatomy reviewer poses Alex in the set: a pose out of place is refused.
    ok("sbr_target", { pane: 3 }, RA);
    const aside = { ...STANDS, joints: Object.fromEntries(Object.entries(STANDS.joints).map(([j, [x, y]]) => [j, [x + 0.4, y]])) };
    expect(err("sbr_target", { pane: 3, change: { why: "Alex at the right.", figures: [aside] } }, RA)).toContain("the set plan has them at");
    const three = ok("sbr_target", { pane: 3, change: { why: "Alex stands, both arms down, five fingers on each hand.", figures: [STANDS] } }, RA);
    expect(three).toMatchObject({ version: 3, points: two.points });
    expect(three.figures).toHaveLength(1);
    // The environment reviewer agrees to what it saw, not to a version it did not see.
    expect(err("sbr_target", { pane: 3, agree: true }, RE)).toContain("LOOK at version 3 first");
    ok("sbr_target", { pane: 3 }, RE);
    expect(err("sbr_target", { pane: 3, agree: true, version: 2 }, RE)).toContain("not the newest any more");
    ok("sbr_target", { pane: 3, agree: true }, RE);
    // Nobody else writes it.
    expect(err("sbr_target", { run_id: s.runId, pane: 3, agree: true }, USER)).toContain("only the reviewers asked");

    // Everybody answered: the scale reviewer agreed to version 2 only, and is asked once more.
    timer();
    expect(run(s.runId).target_job).toMatchObject({ pass: 2 });
    expect(said(s, SC.sessionId).pop()).toContain("version 3 by Anatomy: Alex stands");
    expect(said(s, RE.sessionId).filter((t) => t.includes("TARGET PICTURE"))).toHaveLength(1);
    expect(run(s.runId).target_job!.sessions.scale).toBe(SC.sessionId);
    expect(painting(s)).toBe(false);
    ok("sbr_target", { pane: 3 }, SC);
    ok("sbr_target", { pane: 3, agree: true }, SC);
    timer();

    // Settled: the fix desk paints the whole pane from it.
    expect(run(s.runId).target_job).toBeNull();
    expect(getTarget(s.runId, 3)).toMatchObject({ settled: { v: 3, by: "all", why: "Agreed by Anatomy, Environment, Scale." } });
    expect(err("sbr_target", { pane: 3, agree: true }, SC)).toContain("is settled (version 3)");
    const { t, sid } = desk(s);
    expect(t).toMatchObject({ pane: 3, whole: true, mock: true, target: 3, points: expect.stringContaining("- Oven top below the crate's top"), hint: { figures: [expect.objectContaining({ name: "Alex" })] } });
    expect(t.kind).toBeUndefined();
    const brief = said(s, sid.sessionId).pop()!;
    expect(brief).toContain("painted from the TARGET PICTURE the reviewers agreed on (version 3; sbr_target({ pane: 3 }) shows it)");
    expect(brief).toContain("The pose the reviewers AGREED on. Use it as it is");
    expect(brief).toContain("PAINT OVER THE SET PLAN");
    expect(ok("sbr_target", { pane: 3 }, sid)).toMatchObject({ version: 3, settled: { v: 3 } });

    // The arbiter checks the image against the target, too.
    expect(ok("sbr_pose", { ticket_id: t.id, figures: [STANDS] }, sid)).toMatchObject({ ready: true });
    const path = `.storyboards/${s.runId}/fixes/${t.id}.png`;
    s.host.files[path] = png(100, 80, "from the target");
    ok("sbr_fix_proposed", { ticket_id: t.id, path }, sid);
    ended(sid);
    const c = ok("sbr_arbiter_next", {}, arb(s)).case;
    expect(c.fix_image.checks.map((q: any) => q.key)).toEqual(["figure", "rests", "sides", "depth", "set", "kept", "target"]);

    // The owner sees all of it in the pane's history.
    const h = get("/history", `id=${s.runId}&pane=3`);
    expect(h.target).toMatchObject({
      current: true,
      settled: { v: 3, by: "all" },
      pass: null,
      versions: [
        { v: 1, by: "From the set plan", figures: 0 },
        { v: 2, by: "Scale", why: "The oven is drawn 40% too tall beside the crate." },
        { v: 3, by: "Anatomy", figures: 1 },
      ],
      asked: [
        { role: "Anatomy", agreed: 3 },
        { role: "Environment", agreed: 3 },
        { role: "Scale", agreed: 3 },
      ],
    });
    expect(size(get("/guide", `id=${s.runId}&target=3&v=2`).base64)).toEqual([800, 450]);
    expect(get("/history", `id=${s.runId}&pane=1`).target).toBeNull();
    expect(ledgerLite(s.runId).filter((e) => e.status === "open")).toHaveLength(2);
  });

  it("lets a clearly better drawing replace a worse one while what is still off stays open, and is what other panes of the room take their set from", () => {
    // The live run's S9-07 and S9-08: right figure, right chair, a console a few percent off,
    // rejected four times, and the old drawing with 23 findings stayed.
    const s = closed();
    const job = begin(s);
    vi.setSystemTime(Date.now() + TARGET_LIMITS.passMs + 1000);
    timer();
    expect(job.panes).toEqual([3]);
    const hand = (salt: string) => {
      const { t, sid } = desk(s);
      ok("sbr_pose", { ticket_id: t.id, figures: [STANDS] }, sid);
      const path = `.storyboards/${s.runId}/fixes/${t.id}.png`;
      s.host.files[path] = png(100, 80, salt);
      ok("sbr_fix_proposed", { ticket_id: t.id, path }, sid);
      ended(sid);
      return t;
    };
    const judge = () => {
      const me = arb(s);
      const c = ok("sbr_arbiter_next", {}, me).case;
      for (const x of [{ pane: 3 }, { pane: 3, fix: c.fix_image.ticket }, { pane: 3, guide: c.fix_image.ticket }]) ok("sbr_pane_image", x, me);
      return { me, c, say: { case_id: c.case_id, evidence: c.evidence } };
    };
    const checks = (off: string[] = []) => Object.fromEntries(["figure", "rests", "sides", "depth", "set", "kept", "target"].map((k) => [k, { ok: !off.includes(k), saw: "as in the block picture" }]));
    hand("one");
    const a = judge();
    expect(a.c.fix_image.how_exact).toContain("8% of the frame");
    ok("sbr_arbiter_decide", { ...a.say, decision: "reject", reason: "POSE: her arms are on the wrong shoulders." }, a.me);
    // The next try is made from the same agreed target.
    expect(desk(s).t).toMatchObject({ target: 1, again: expect.stringContaining("wrong shoulders") });
    hand("two");
    const b = judge();
    const [hands, oven] = ["Six fingers", "Oven is on"].map((m) => ledgerLite(s.runId).find((e) => e.message.includes(m))!.id);
    const yes = { ...b.say, decision: "accept", reason: "The figure is right and the room reads far better than before." };
    // Never with a wrong body, and never without keeping what is off open.
    expect(err("sbr_arbiter_decide", { ...yes, checks: checks(["figure"]), keep: [oven] }, b.me)).toContain("checks.figure is not ok");
    expect(err("sbr_arbiter_decide", { ...yes, checks: checks(["depth"]) }, b.me)).toContain("accept it and name in keep every ask it does not fix");
    const old = getPanes(s.runId, run(s.runId).sb_rev)[3].image;
    ok("sbr_arbiter_decide", { ...yes, checks: { ...checks(["depth"]), kept: { ok: false, saw: "the canister on the left counter is gone" } }, keep: [oven] }, b.me);
    const next = buildPaneTickets(run(s.runId), getReview(s.runId, s.reviewId)!).tickets.find((t) => t.pane === 3)!;
    expect(next.restore).toBe("the canister on the left counter is gone");
    expect(ticketBrief(run(s.runId), next)).toMatch(/BRING BACK.*the canister on the left counter/);
    expect(getPanes(s.runId, run(s.runId).sb_rev)[3].image).not.toBe(old);
    const status = (id: string) => ledgerLite(s.runId).find((e) => e.id === id)!.status;
    expect([status(hands), status(oven)]).toEqual(["fixed", "open"]);

    // A decision that changes the pane next to it gives that pane a finding.
    expect(err("sbr_story_decision", { question: "Is the oven door open?", answer: "Open.", why: "She takes the tray out.", panes: [4], redraw: [5] }, ORC)).toContain("redraw names panes the decision is about");
    const d = ok("sbr_story_decision", { question: "Is the oven door open?", answer: "Open, the tray half out.", why: "She takes the tray out in the next pane.", panes: [3, 4], redraw: [4] }, ORC);
    expect(d.findings).toHaveLength(1);
    expect(ledgerLite(s.runId).find((e) => e.id === d.findings[0])).toMatchObject({ pane: 4, role: "environment", status: "open", provenance: "reviewer", originator: { session_id: null } });
    // Its ticket takes the look of the set from the accepted drawing of the same room, once
    // nothing about the set is open there any more.
    const env = getEnv(s.runId, 1)!;
    putEnv({ ...env, cameras: { ...env.cameras, "4": env.cameras["3"] }, positions: { ...env.positions, "4": env.positions["3"] } });
    putShotPlan(s.runId, 1, getPanes(s.runId, run(s.runId).sb_rev).map((p) => ({ id: p.label, room_id: "GALLEY", cast: [], action: "", dialogue: [] })) as any);
    putRun({ ...run(s.runId), shot_plan_rev: 1, trial: null } as any);
    const four = () => buildPaneTickets(run(s.runId), getReview(s.runId, s.reviewId)!).tickets.find((t) => t.pane === 4)!;
    expect(four()).toMatchObject({ whole: true, mock: true });
    expect(four().anchor).toBeUndefined();
    post("/room/decide", { id: s.runId, ledger_id: oven, status: "fixed", note: "Fine by me." });
    expect(status(oven)).toBe("fixed");
    expect(four().anchor).toMatchObject({ pane: 3, label: "S4-04", path: expect.stringContaining("/fixes/") });
    expect(ticketBrief(run(s.runId), four())).toContain("SET REFERENCE: pane 3 (S4-04) is an ACCEPTED drawing of this room");
  });

  it("accepts an image that fixes all it was asked although it has a small new flaw, which becomes a finding of its own", () => {
    const s = closed();
    begin(s);
    vi.setSystemTime(Date.now() + TARGET_LIMITS.passMs + 1000);
    timer();
    const { t, sid } = desk(s);
    ok("sbr_pose", { ticket_id: t.id, figures: [STANDS] }, sid);
    const path = `.storyboards/${s.runId}/fixes/${t.id}.png`;
    s.host.files[path] = png(100, 80, "fine");
    ok("sbr_fix_proposed", { ticket_id: t.id, path }, sid);
    ended(sid);
    const me = arb(s);
    const c = ok("sbr_arbiter_next", {}, me).case;
    for (const x of [{ pane: 3 }, { pane: 3, fix: c.fix_image.ticket }, { pane: 3, guide: c.fix_image.ticket }]) ok("sbr_pane_image", x, me);
    const all = Object.fromEntries(c.fix_image.checks.map((q: any) => [q.key, { ok: true, saw: "as in the block picture" }]));
    const out = ok("sbr_arbiter_decide", { case_id: c.case_id, evidence: c.evidence, decision: "accept", reason: "Hands and oven are right, one lamp too many.", checks: { ...all, kept: { ok: false, saw: "an extra lamp low on the left wall" } } }, me);
    expect(out).toMatchObject({ status: "accepted", filed: expect.stringMatching(/^SB-F/) });
    const open = ledgerLite(s.runId).filter((e) => e.status === "open");
    expect(open).toMatchObject([{ id: out.filed, pane: 3, severity: "MINOR", role: "environment", message: expect.stringContaining("an extra lamp low on the left wall") }]);
  });

  it("goes to the arbiter when the reviewers are still split after two passes", () => {
    const s = closed();
    const job = begin(s);
    const SC = { sessionId: job.sessions.scale };
    const RA = { sessionId: job.sessions.anatomy };
    const RE = { sessionId: job.sessions.environment };
    ok("sbr_target", { pane: 3 }, SC);
    ok("sbr_target", { pane: 3, change: { why: "The table is far too short.", points: ["Table as long as the plan has it."] } }, SC);
    ok("sbr_target", { pane: 3 }, RE);
    ok("sbr_target", { pane: 3, change: { why: "The oven belongs left of the table.", points: ["Oven left of the table."] } }, RE);
    // The anatomy reviewer ends its turns without a word: reminded once, then left out.
    expect(ended(RA)).toMatchObject({ target: "reminded" });
    expect(said(s, RA.sessionId).pop()).toContain("still waits for you");
    expect(ended(RA)).toMatchObject({ target: "silent" });
    timer();
    expect(run(s.runId).target_job).toMatchObject({ pass: 2 });
    ok("sbr_target", { pane: 3 }, SC);
    ok("sbr_target", { pane: 3, change: { why: "Both: the table at its length, and the oven left of it.", points: ["Table as long as the plan has it.", "Oven left of the table."] } }, SC);
    timer();
    // Split still: nobody is asked a third time.
    expect(run(s.runId).target_job).toMatchObject({ pass: 3 });
    expect(err("sbr_target", { pane: 3, agree: true }, RE)).toContain("the arbiter settles it");
    expect(get("/history", `id=${s.runId}&pane=3`).target).toMatchObject({ pass: 3, waiting: ["Arbiter"] });
    timer();
    const me = arb(s);
    const c = ok("sbr_arbiter_next", {}, me).case;
    expect(c).toMatchObject({ kind: "target", case_id: "target:3", target: { versions: [{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4, by: "Scale" }], agreed: { Anatomy: "did not answer", Environment: 3, Scale: 4 } } });
    const say = { case_id: c.case_id, evidence: c.evidence, decision: "choose", reason: "The plan has the oven left of the table, at this length." };
    expect(err("sbr_arbiter_decide", say, me)).toContain("version is required");
    expect(err("sbr_arbiter_decide", { ...say, version: 4 }, me)).toContain("LOOK at it first: sbr_target({ pane: 3, version: 4 })");
    ok("sbr_target", { pane: 3, version: 4 }, me);
    expect(err("sbr_target", { pane: 3, agree: true }, me)).toContain("only the reviewers asked");
    ok("sbr_arbiter_decide", { ...say, version: 4, must_change: "- Alex stands right of the oven." }, me);
    expect(getTarget(s.runId, 3)).toMatchObject({ settled: { v: 5, by: "arbiter" }, versions: expect.arrayContaining([expect.objectContaining({ v: 5, by: "arbiter", points: ["Table as long as the plan has it.", "Oven left of the table.", "Alex stands right of the oven."] })]) });
    ended(me);
    timer();
    expect(run(s.runId).target_job).toBeNull();
    expect(desk(s).t).toMatchObject({ target: 5, points: expect.stringContaining("- Alex stands right of the oven.") });
  });

  it("is not carried over past a story decision that changes the pane", () => {
    const e = (over: any) => ({ id: "SB-F1", pane: 3, status: "open", message: "Story decision SD-46: EDIT: a left hand.", updated_at: "2027-01-01T11:00:00.000Z", ...over }) as any;
    const before = "2026-12-29T04:00:00.000Z";
    expect(decidedSince([e({})], 3, before)).toBe(true);
    expect(decidedSince([e({})], 3, "2027-01-01T12:00:00.000Z")).toBe(false);
    expect(decidedSince([e({ status: "fixed" })], 3, before)).toBe(false);
    expect(decidedSince([e({ message: "Six fingers" })], 3, before)).toBe(false);
    expect(decidedSince([e({})], 4, before)).toBe(false);
    // In a run: the target agreed before it starts anew, with nobody posed and no old points.
    const s = closed();
    begin(s);
    vi.setSystemTime(Date.now() + TARGET_LIMITS.passMs + 1000);
    timer();
    expect(getTarget(s.runId, 3)!.settled).toBeTruthy();
    vi.setSystemTime(Date.now() + 60_000);
    ok("sbr_story_decision", { question: "Which arm is near us?", answer: "EDIT: the near arm is the left one.", why: "On the back, head to the right.", panes: [3], about: "anatomy", redraw: [3] }, ORC);
    expect(decidedSince(ledgerLite(s.runId), 3, getTarget(s.runId, 3)!.settled!.at)).toBe(true);
  });

  it("does not wait for ever: with nobody answering the first version is painted from", () => {
    const s = closed();
    const job = begin(s);
    vi.setSystemTime(Date.now() + TARGET_LIMITS.nudgeMs + 1000);
    timer();
    expect(said(s, job.sessions.environment).pop()).toContain("still waits for you");
    expect(run(s.runId).target_job).toMatchObject({ pass: 1 });
    vi.setSystemTime(Date.now() + TARGET_LIMITS.passMs);
    timer();
    expect(run(s.runId).target_job).toBeNull();
    expect(getTarget(s.runId, 3)).toMatchObject({ settled: { v: 1, by: "nobody" } });
    expect(desk(s).t).toMatchObject({ target: 1, whole: true, points: "- Oven right of Alex, in front of the counter.\n- One table behind her." });
    // The next round starts from what was agreed, as long as the drawing is the same.
    expect(run(s.runId).extension!.targeted).toEqual([s.reviewId]);
  });

  it("changes nothing for a run that did not ask for it", () => {
    const s = closed();
    resume(s, { more_rounds: 2, trial_panes: [3] });
    timer();
    arbitrate(s, () => ({ decision: "drawing", must_change: POINTS }));
    timer();
    expect(run(s.runId).target_job ?? null).toBeNull();
    expect(run(s.runId).settings.roles).toEqual(["anatomy", "environment"]);
    expect(desk(s).t.target).toBeUndefined();
    expect(ok("sbr_target", { run_id: s.runId, pane: 3 }, USER)).toMatchObject({ target: null });
  });
});
