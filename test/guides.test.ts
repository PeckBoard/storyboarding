// Fixes guided by pictures (src/guides.ts, setMock.ts, mannequin.ts, raster.ts;
// docs/WRITER.md): the two pictures, the body-part ticket and what the arbiter
// has to answer, the trial, and the words route.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetChecks } from "../src/autopilot";
import { editOfCurrent, fixDeskNudge, getRound, learned, listRounds, ticketBrief } from "../src/fixdesk";
import { type PoseGuide, REACH, drawPose, figureIn } from "../src/mannequin";
import { Canvas, grow, maskXpm } from "../src/raster";
import { getLedgerEntry, ledgerLite } from "../src/records";
import { decideWords, wordCases } from "../src/rounds";
import { postureIn } from "../src/guides";
import { drawSetMock, mockLabel, restingOf, standingHeight } from "../src/setMock";
import { getEnv, getPanes, getShotPlan, putEnv, putRun, putShotPlan, getReview } from "../src/store";
import { type EnvModel, emptyEnv } from "../src/types";
import { type Auto, BOX, FIX_MODEL, HAND_POSE, USER, arb, arbitrate, ended, err, ok, png, reviewAs, run, seedAuto, timer, triage } from "./autoSeed";

/// The pixels of a palette PNG, checked chunk by chunk.
function decode(b64: string): { w: number; h: number; at: (x: number, y: number) => number[] } {
  const b = Buffer.from(b64, "base64");
  expect(b.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const parts: Record<string, Buffer> = {};
  for (let i = 8; i < b.length; ) {
    const n = b.readUInt32BE(i);
    parts[b.toString("latin1", i + 4, i + 8)] = b.subarray(i + 8, i + 8 + n);
    i += 12 + n;
  }
  expect(Object.keys(parts)).toEqual(["IHDR", "PLTE", "IDAT", "IEND"]);
  const w = parts.IHDR.readUInt32BE(0);
  const h = parts.IHDR.readUInt32BE(4);
  const raw = inflateSync(parts.IDAT);
  expect(raw.length).toBe((w + 1) * h);
  return { w, h, at: (x, y) => [...parts.PLTE.subarray(raw[y * (w + 1) + 1 + x] * 3).subarray(0, 3)] };
}

/// Two rooms' worth of the galley of the live run (set plan r15).
function galley(runId = "rn-1"): EnvModel {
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
    items: [item("TABLES", "West table, first of two", 15.8, -14.2, 1.15, 3.8, 0.76), item("OVEN", "Displaced dusty electric oven", 18.8, -13.8, 0.8, 0.7, 0.62), item("FIELD", "Shimmering blue transparent barrier", 19, -12.4, 4, 0.04, 3)],
    characters: [{ id: "ALEX", name: "Alex", heightM: 1.68, colour: "#61B6E4" }],
    positions: { "3": { ALEX: { x: 18, y: -11.85, facingDeg: 298 } } },
    cameras: { "3": { x: 20.6, y: -10.6, z: 1.25, yawDeg: 220, pitchDeg: -8, fovDeg: 61, aspect: 1.778 } },
  } as EnvModel;
}

describe("the picture buffer", () => {
  it("writes a PNG any reader opens, and XPM files that stay small whatever the colours", () => {
    const c = new Canvas(300, 20, [10, 20, 30]);
    c.rect(5, 5, 280, 9, c.colour([200, 100, 50]));
    for (let x = 0; x < 300; x++) c.px[15 * 300 + x] = c.colour([x % 7, x % 3, 0]);
    const p = decode(c.png());
    expect([p.w, p.h]).toEqual([300, 20]);
    expect([p.at(0, 0), p.at(5, 5), p.at(279, 8), p.at(280, 8), p.at(13, 15)]).toEqual([[10, 20, 30], [200, 100, 50], [200, 100, 50], [10, 20, 30], [6, 1, 0]]);
    expect(c.xpm()).toMatch(/^\/\* XPM \*\/\nstatic char \*guide\[\] = \{\n"300 20 \d+ 2",\n"AA c #0a141e",\n/);
    // The tallest and darkest picture there is, as the host call counts it:
    // the live run's S9-37 took 4.9 MB of the 4 MiB as a PNM file.
    expect(Buffer.byteLength(JSON.stringify(new Canvas(800, 1400, [0, 0, 0]).xpm()), "utf8")).toBeLessThan(2.4e6);
    const m = new Uint8Array(100);
    m[55] = 1;
    expect(maskXpm(m, 10, 10).split("\n")[10]).toBe('"AAAAAAAAAAABAAAAAAAA",');
    expect([...grow(m, 10, 10, 1)].reduce((a, b) => a + b, 0)).toBe(9);
  });
});

describe("the set mock", () => {
  it("shows left, right and what is nearer as the pane's camera sees it", () => {
    const env = galley();
    const m = drawSetMock(env, 3, env.cameras["3"], env.positions["3"]);
    // The live run's S7-04: this camera has Alex on the LEFT and the oven right.
    const x = Object.fromEntries(m.objects.map((o) => [o.id, o]));
    expect(x.ALEX.x).toBeLessThan(0.4);
    expect(x.OVEN.x).toBeGreaterThan(0.6);
    expect(x.ALEX.distance_m).toBeLessThan(x.OVEN.distance_m);
    expect(m.objects.map((o) => o.x)).toEqual([...m.objects.map((o) => o.x)].sort((a, b) => a - b));
    // A barrier one sees through hides nothing.
    expect(x.FIELD).toBeDefined();
    const p = decode(m.canvas.png());
    expect([p.w, p.h]).toEqual([800, 450]);
    // Behind a wall there is nothing to see of it, and nothing to say.
    const far = { ...env, items: [...env.items, { ...env.items[2], id: "BREACH", name: "Hull breach, open centre", x: 40, y: -7, w: 0.1, d: 12, h: 3 }], walls: [...env.walls, { id: "W18", x1: 14, y1: -9, x2: 22, y2: -9, height: 3.4 }] };
    expect(drawSetMock(far, 3, { ...env.cameras["3"], yawDeg: 0 }, {}).objects.map((o) => o.id)).not.toContain("BREACH");
    // From the other side the two change places.
    const back = drawSetMock(env, 3, { ...env.cameras["3"], x: 16.6, y: -16.4, yawDeg: 48 }, env.positions["3"]);
    const y = Object.fromEntries(back.objects.map((o) => [o.id, o]));
    expect(y.ALEX.x).toBeGreaterThan(y.OVEN.x);
  });

  it("draws a rail as a bar at its height, not as a wall that hides who holds it", () => {
    // The live run's S9-06, set plan r15.
    const thing = (id: string, name: string, x: number, y: number, w: number, d: number, h: number) => ({ id, name, room: "ENG", x, y, w, d, h, rotationDeg: 0, source: "S9", provisional: true, positionsByPane: null });
    const env = {
      ...galley(),
      walls: [{ id: "W26", x1: 26, y1: -13, x2: 36, y2: -13, height: 6 }],
      items: [
        thing("RAILS", "Continuous handholds along south side of crossing at z 1.15, grips every 0.45 m", 28.35, -6.52, 4.65, 0.09, 1.15),
        thing("CONSOLE", "Intact central multi-screen console, faces west", 31.65, -7, 0.64, 1.75, 1.2),
        thing("PIPES", "Burst dry ceiling pipes", 30, -11, 0.6, 2, 0.8),
      ],
      positions: { "80": { ALEX: { x: 26.14, y: -7, facingDeg: 0 } } },
    } as EnvModel;
    const m = drawSetMock(env, 80, { x: 26.15, y: -5, z: 1.16, yawDeg: 306, pitchDeg: -2, fovDeg: 100, aspect: 1.778 }, env.positions["80"]);
    const x = Object.fromEntries(m.objects.map((o) => [o.id, o]));
    expect(x.RAILS.share).toBeLessThan(0.05);
    expect(x.ALEX.share).toBeGreaterThan(0.05);
    expect(x.CONSOLE).toBeDefined();
    // A posed figure takes the block's place, and the rail still passes in
    // front of it: the depth is the plan's.
    const at = env.positions["80"].ALEX;
    const cam = { x: 26.15, y: -5, z: 1.16, yawDeg: 306, pitchDeg: -2, fovDeg: 100, aspect: 1.778 };
    const stand = standingHeight(cam, at, 1.68)!;
    const f = figureIn({ name: "", height: stand.height, joints: { pelvis: [0.2, 0.62], neck: [0.2, 0.4] }, depth: {}, hands: {}, face: null, parts: ["torso"] }, 1.68, stand.distance, 800, 450);
    const posed = drawSetMock(env, 80, cam, env.positions["80"], { figures: [{ id: "ALEX", name: "Alex", distance: stand.distance, paint: f.paint }], bare: true });
    const rails = posed.objects.find((o) => o.id === "RAILS")!;
    expect(rails.from).toBeLessThan(0.17);
    expect(posed.objects.filter((o) => o.id === "ALEX")).toHaveLength(1);
    expect(x.PIPES).toBeDefined();
  });

  it("lays somebody ON a bed, not in it", () => {
    // The live run's S1-01: a standing stand-in in a slab was painted as Alex sunk into it to the chest.
    const env = {
      ...galley(),
      items: [{ id: "SLAB", name: "Opaque matte white metal slab. Solid apron to floor", room: "GALLEY", x: 4.6, y: 0.9, w: 2.2, d: 1, h: 0.95, rotationDeg: 0, source: "S1", provisional: false, positionsByPane: null }],
      walls: [],
      rooms: [{ id: "GALLEY", name: "Waking", x: 0, y: 0, w: 8, h: 8, level: 0 }],
      positions: { "0": { ALEX: { x: 4.6, y: 0.9, facingDeg: 0 } } },
    } as EnvModel;
    const cam = { x: 4.8, y: 5.8, z: 1.95, yawDeg: 267, pitchDeg: -20, fovDeg: 60, aspect: 1.778 };
    const at = env.positions["0"].ALEX;
    expect(restingOf(env, 0, at)).toMatchObject({ z: 0.95, on: "SLAB" });
    expect(restingOf(env, 0, { ...at, x: 7 })).toMatchObject({ z: 0, on: null });
    expect(restingOf(env, 0, { ...at, z: 1.8 })).toMatchObject({ z: 1.8, on: null });
    const seen = (p: object) => Object.fromEntries(drawSetMock(env, 0, cam, { ALEX: { ...at, ...p } }).objects.map((o) => [o.id, o]));
    const lying = seen({ posture: "lying" });
    const standing = seen({});
    // Along the slab, inside its length, all of the body to be seen.
    expect(lying.ALEX.from).toBeGreaterThan(lying.SLAB.from - 0.01);
    expect(lying.ALEX.to).toBeLessThan(lying.SLAB.to + 0.01);
    expect(lying.ALEX.to - lying.ALEX.from).toBeGreaterThan((standing.ALEX.to - standing.ALEX.from) * 2);
    expect(drawSetMock(env, 0, cam, env.positions["0"]).notes.join()).toContain("ON SLAB");
    // A posed figure too: the slab hides none of it.
    const joints = { head: [0.35, 0.42], neck: [0.4, 0.43], pelvis: [0.52, 0.44] };
    const s = standingHeight(cam, { ...at, z: 0.95 }, 1.68)!;
    const f = figureIn({ name: "", height: s.height, joints, depth: { neck: "flat", pelvis: "flat", head: "flat" }, hands: {}, face: null, parts: ["torso"] } as any, 1.68, s.distance + 0.6, 800, 450);
    const share = (on?: string) => drawSetMock(env, 0, cam, env.positions["0"], { figures: [{ id: "ALEX", name: "Alex", distance: s.distance, paint: f.paint, ...(on ? { on, top: 0.95 } : {}) }], bare: true }).objects.find((o) => o.id === "ALEX")?.share ?? 0;
    expect(share("SLAB")).toBeGreaterThan(share());
    expect(["Alex lies asleep on the slab.", "Alex sits up on the slab, hibernation over.", "She sits in the pilot seat.", "Alex stands by the slab where she was lying.", "Alex reaches for the locker."].map(postureIn)).toEqual(["lying", "sitting", "sitting", null, null]);
  });

  it("leaves out whoever's own eyes the camera is, and stays quick with a long list", () => {
    const env = galley();
    const own = drawSetMock(env, 3, { ...env.cameras["3"], x: 18, y: -11.85, z: 1.57 }, env.positions["3"]);
    expect(own.objects.some((o) => o.id === "ALEX")).toBe(false);
    expect(own.notes.join()).toContain("their own view");
    expect(mockLabel("Pressurization vent • z 2.6")).toBe("PRESSURIZATION VENT");
    expect(mockLabel("Displaced dusty electric oven")).toBe("DUSTY ELECTRIC OVEN");
    expect(mockLabel("West table, first of two")).toBe("WEST TABLE");
  });
});

const arm = (wrist: [number, number]): PoseGuide => ({
  figures: [{ name: "", height: 1, joints: { r_shoulder: [0.4, 0.4], r_elbow: [0.4, 0.57], r_wrist: wrist }, depth: {}, hands: { r: { dir: [0, -1, 0], palm: [0, 0, 1], curl: [0.2, 0.2, 0.2, 0.2, 0.2], spread: 0.3 } }, face: null, parts: ["r_arm", "r_hand"] }],
  cover: [],
  move: null,
});

describe("the mannequin", () => {
  it("says when a limb is marked longer than it can be, and asks which way a short one goes", () => {
    expect(REACH).toBeCloseTo(0.384, 3);
    const good = drawPose(arm([0.4, 0.725]), 1600, 900);
    expect(good.problems).toEqual([]);
    expect(good.lengths).toMatchObject({ r_elbow: 99, r_wrist: 99 });
    expect(drawPose(arm([0.4, 0.85]), 1600, 900).problems[0]).toMatch(/r_wrist: r_elbow to r_wrist is marked 78% longer than it can be/);
    expect(drawPose(arm([0.4, 0.63]), 1600, 900).problems[0]).toContain('depth.r_wrist must say "front"');
    const none = arm([0.4, 0.725]);
    none.figures[0].hands = {};
    expect(drawPose(none, 1600, 900).problems[0]).toContain("r_hand needs hands.r");
  });

  it("has a right thumb on the viewer's right when the palm faces the viewer with the fingers up, and a left one on the left", () => {
    const hand = (s: "r" | "l", palm: [number, number, number]): number => {
      const d = drawPose({ figures: [{ name: "", height: 2, joints: { [`${s}_wrist`]: [0.5, 0.6] }, depth: {}, hands: { [s]: { dir: [0, 1, 0], palm, curl: [0, 0, 0, 0, 0], spread: 0.2 } }, face: null, parts: [`${s}_hand`] }], cover: [], move: null } as any, 1600, 900);
      // The thumb leaves the hand low, near the wrist: which side is wider there?
      const { w, h } = d.canvas;
      const wrist = ((0.5 * 1600 - d.crop.x) / d.crop.w) * w;
      const row = Math.round(((0.6 * 900 - 2 * 900 * 0.045 - d.crop.y) / d.crop.h) * h);
      const xs = Array.from({ length: w }, (_, x) => x).filter((x) => d.put[row * w + x]);
      return (xs[0] + xs[xs.length - 1]) / 2 - wrist;
    };
    expect(hand("r", [0, 0, 1])).toBeGreaterThan(4);
    expect(hand("l", [0, 0, 1])).toBeLessThan(-4);
    // Seen from the back of the hand it is the other way round.
    expect(hand("r", [0, 0, -1])).toBeLessThan(-4);
  });

  it("covers only the part and its outline, in a crop of the pane's shape, and a moved thing leaves grey behind", () => {
    const g = arm([0.4, 0.725]);
    g.cover = [[[0.44, 0.4], [0.5, 0.4], [0.5, 0.5], [0.44, 0.5]]];
    g.move = { area: [[0.6, 0.7], [0.66, 0.7], [0.66, 0.78], [0.6, 0.78]], dx: -0.1, dy: 0 };
    const d = drawPose(g, 1600, 900);
    expect(d.crop.w / d.crop.h).toBeCloseTo(1600 / 900, 1);
    const at = (m: Uint8Array, x: number, y: number) => m[Math.round(((y * 900 - d.crop.y) / d.crop.h) * d.canvas.h) * d.canvas.w + Math.round(((x * 1600 - d.crop.x) / d.crop.w) * d.canvas.w)];
    expect([at(d.put, 0.4, 0.5), at(d.put, 0.47, 0.45), at(d.put, 0.63, 0.74), at(d.put, 0.35, 0.5)]).toEqual([1, 1, 1, 0]);
    expect([at(d.moved!, 0.53, 0.74), at(d.moved!, 0.63, 0.74)]).toEqual([1, 0]);
    const share = d.area.reduce((a, b) => a + b, 0) / d.area.length;
    expect(share).toBeLessThan(0.35);
  });
});

beforeEach(() => {
  forgetChecks();
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
});
afterEach(() => void vi.useRealTimers());

const byMsg = (s: Auto, m: string) => ledgerLite(s.runId).find((e) => e.message.includes(m))!;

/// A closed run with a wrong thumb (1), a wrong set and a wrong hand (3), and
/// a small prop beside a wrong hand (5), and the galley as its set plan.
function closed(): Auto {
  const s = seedAuto({ fixModel: null, roles: ["anatomy", "environment"] });
  const small = { box: BOX };
  reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Thumb on the wrong side", ...small }], 3: [{ message: "Six fingers", ...small }], 5: [{ message: "Nail missing", ...small }] });
  reviewAs(s.reviewId, "environment", { sessionId: "r-e" }, { 3: [{ message: "RESTAGE: Oven is on the wrong side" }], 5: [{ message: "Lamp is lit", ...small }] });
  triage(s, s.reviewId, { sessionId: "fr-1" }, () => ({ status: "open" }));
  ended("fr-1");
  expect(run(s.runId).status).toBe("closed");
  putEnv(galley(s.runId));
  const r = run(s.runId);
  putRun({ ...r, env_rev: 1, converter: "ffmpeg", settings: { ...r.settings, fix_model: FIX_MODEL } } as any);
  vi.setSystemTime(Date.now() + 60_000);
  return s;
}

function resume(s: Auto, args: Record<string, unknown>): any {
  const dry = ok("sbr_resume", { run_id: s.runId, ...args }, USER);
  return ok("sbr_resume", { run_id: s.runId, ...args, dry_run: false, confirm: dry.confirm }, USER);
}

const desk = (s: Auto) => {
  const round = getRound(s.runId, s.reviewId)!;
  return { round, sid: { sessionId: round.session_id! }, t: round.tickets.find((x) => x.id === round.current)! };
};

/// Alex standing where the galley plan has them in pane 3.
const STANDS = {
  name: "Alex",
  joints: { pelvis: [0.29, 0.55], neck: [0.29, 0.27], head: [0.29, 0.18], r_shoulder: [0.24, 0.29], r_elbow: [0.23, 0.44], r_wrist: [0.235, 0.58], l_shoulder: [0.34, 0.29], l_elbow: [0.35, 0.44], l_wrist: [0.345, 0.58], r_hip: [0.265, 0.56], r_knee: [0.262, 0.78], r_ankle: [0.265, 1.0], l_hip: [0.315, 0.56], l_knee: [0.318, 0.78], l_ankle: [0.315, 1.0] },
  parts: ["head", "torso", "r_arm", "l_arm", "r_leg", "l_leg"],
};

function handIn(s: Auto): string {
  const { sid, t } = desk(s);
  if (t.kind === "limb") ok("sbr_pose", { ticket_id: t.id, ...HAND_POSE }, sid);
  if (t.whole && t.mock) expect(ok("sbr_pose", { ticket_id: t.id, figures: [STANDS] }, sid)).toMatchObject({ ready: true, problems: [] });
  const path = `.storyboards/${s.runId}/fixes/${t.id}.png`;
  s.host.files[path] = png(100, 80, `fixed ${t.id}`);
  ok("sbr_fix_proposed", { ticket_id: t.id, path }, sid);
  ended(sid);
  return t.id;
}

describe("a round of guided fixes", () => {
  it("paints a hand over a mannequin, a wrong set from its mock, and the hand that is still wrong after it", () => {
    const s = closed();
    resume(s, { more_rounds: 2 });
    timer();
    // The layout first: plan or drawing, and what the new one must get right.
    const judge = arb(s);
    const q = ok("sbr_arbiter_next", {}, judge).case;
    expect(q).toMatchObject({ kind: "plan", case_id: "plan:3", open_on_pane: [expect.stringContaining("Six fingers")] });
    ok("sbr_pane_image", { pane: 3 }, judge);
    ok("sbr_set_mock", { pane: 3 }, judge);
    expect(err("sbr_arbiter_decide", { case_id: q.case_id, evidence: q.evidence, decision: "drawing", reason: "The plan matches the manuscript here." }, judge)).toContain("at most five short points");
    const points = "- Oven right of Alex, in front of the counter.\n- One table behind her.";
    arbitrate(s, () => ({ decision: "drawing", must_change: points }));
    const { round, sid, t } = desk(s);
    const live = round.tickets.filter((x) => x.status !== "rejected");
    expect(live.map((x) => [x.pane, x.kind ?? (x.whole ? "whole" : "area"), !!x.mock, x.asks.length, x.rest?.length ?? 0])).toEqual([[1, "limb", false, 1, 0], [3, "whole", true, 2, 0], [5, "area", false, 1, 1]]);
    expect(s.host.sent.filter((m) => m.session_id === sid.sessionId).pop()!.text).toContain("BODY PART");

    // Pane 1: no image before a pose, and none from an impossible one.
    expect(err("sbr_fix_proposed", { ticket_id: t.id, path: "x.png" }, sid)).toContain("sbr_pose first");
    const long = { ...HAND_POSE, figures: [{ height: 1, joints: { r_shoulder: [0.1, 0.1], r_elbow: [0.6, 0.1], r_wrist: [0.6, 0.3] }, parts: ["r_arm"] }] };
    expect(ok("sbr_pose", { ticket_id: t.id, ...long }, sid)).toMatchObject({ ready: false, problems: expect.arrayContaining([expect.stringContaining("longer than it can be")]) });
    const posed = ok("sbr_pose", { ticket_id: t.id, ...HAND_POSE }, sid);
    expect(posed).toMatchObject({ ready: true, problems: [], plate: `.storyboards/${s.runId}/guides/${t.id}-plate.png` });
    expect(posed.next).toContain("maskedmerge");
    decode(posed._image_base64);
    expect(s.host.texts[`.storyboards/${s.runId}/guides/${t.id}-guide.xpm`]).toMatch(/^\/\* XPM/);
    expect(err("sbr_fix_proposed", { ticket_id: t.id, generated: "../x.png" }, sid)).toContain("folder-relative");
    const back = ok("sbr_fix_proposed", { ticket_id: t.id, generated: ".peckboard/generated-images/a.png" }, sid);
    expect(back.command).toContain("-i .peckboard/generated-images/a.png");
    expect(back.command).toContain("gblur");

    // Pane 3 is painted over the set plan, with Alex posed in it.
    const first = handIn(s);
    const told = s.host.sent[s.host.sent.length - 1].text;
    expect(told).toContain("PAINT OVER THE SET PLAN");
    expect(told).toContain(points);
    expect(told).toContain("Six fingers");
    expect(told).not.toContain("Oven is on the wrong side");
    expect(told).toContain(`Settled by the points above: ${byMsg(s, "Oven is on").id}`);
    expect(s.host.sent[s.host.sent.length - 1].text).toContain("sbr_set_mock({ pane: 3 })");
    expect(s.host.sent[s.host.sent.length - 1].text).toMatch(/ALEX is 0\.9\d of the frame's HEIGHT tall here.*shoulder to elbow 0\.1[56]/);
    const block = desk(s).t.id;
    expect(err("sbr_fix_proposed", { ticket_id: block, path: "x.png" }, sid)).toContain("sbr_pose first");
    expect(ok("sbr_pose", { ticket_id: block, figures: [] }, sid)).toMatchObject({ ready: false, problems: [expect.stringContaining("ALEX is in this picture")] });
    const aside = { ...STANDS, joints: Object.fromEntries(Object.entries(STANDS.joints).map(([j, [x, y]]) => [j, [x + 0.4, y]])) };
    expect(ok("sbr_pose", { ticket_id: block, figures: [aside] }, sid).problems[0]).toContain("the set plan has them at");
    const base = ok("sbr_pose", { ticket_id: block, figures: [STANDS] }, sid);
    // Their size is the plan's: nobody has to guess it.
    expect(base).toMatchObject({ ready: true, heights: { ALEX: expect.closeTo(0.93, 1) }, base: `.storyboards/${s.runId}/guides/${block}-base.png` });
    expect(base.left_to_right.filter((o: any) => o.id === "ALEX")).toHaveLength(1);
    expect(s.host.texts[`.storyboards/${s.runId}/guides/${block}-base.xpm`]).toContain('"800 450 ');
    const mock = ok("sbr_set_mock", { pane: 3 }, sid);
    expect(mock.left_to_right.map((o: any) => o.id)).toContain("OVEN");
    handIn(s);
    handIn(s);
    expect(getRound(s.runId, s.reviewId)!.status).toBe("done");

    // The arbiter: every picture looked at, every question answered.
    const me = arb(s);
    const c = ok("sbr_arbiter_next", {}, me).case;
    expect(c.fix_image.checks.map((q: any) => q.key)).toEqual(["fingers", "thumbs", "limbs", "joined"]);
    for (const x of [{ pane: 1 }, { pane: 1, fix: first }]) ok("sbr_pane_image", x, me);
    const say = { case_id: c.case_id, evidence: c.evidence, decision: "accept", reason: "The thumb is on the right side now." };
    expect(err("sbr_arbiter_decide", say, me)).toContain("LOOK at what was expected");
    decode(ok("sbr_pane_image", { pane: 1, guide: first }, me)._image_base64);
    expect(err("sbr_arbiter_decide", say, me)).toContain("checks.fingers is required");
    const checks = Object.fromEntries(c.fix_image.checks.map((q: any) => [q.key, { ok: true, saw: "five, thumb to the right" }]));
    expect(err("sbr_arbiter_decide", { ...say, checks: { ...checks, thumbs: { ok: false, saw: "both on the left" } } }, me)).toContain("better is not fixed");

    // Pane 1 rejected once: painted once more, told why. Pane 3 accepted with
    // the hand still wrong: the hand alone. Pane 5: the hand that waited.
    const hand = byMsg(s, "Six fingers").id;
    const seen: string[] = [];
    arbitrate(s, (x) => {
      const again = seen.includes(x.fix_image.label);
      seen.push(x.fix_image.label);
      if (x.fix_image.pane === 1) return again ? { decision: "accept" } : { decision: "reject", reason: "The thumb is still on the left side." };
      return { decision: "accept", ...(x.fix_image.pane === 3 && !again ? { keep: [hand] } : {}) };
    });
    const more = getRound(s.runId, s.reviewId)!;
    expect(more.status).toBe("working");
    expect(more.tickets.slice(6).map((x) => [x.pane, x.kind, x.asks.map((a) => a.message), x.again ?? null])).toEqual([
      [1, "limb", ["Thumb on the wrong side"], "The thumb is still on the left side."],
      [3, "limb", ["Six fingers"], null],
      [5, "limb", ["Nail missing"], null],
    ]);
    // The new tickets start from the image just accepted.
    expect(more.tickets[7].orig_path).toContain("/fixes/");
    for (let i = 0; i < 3; i++) handIn(s);
    arbitrate(s, (x) => (x.fix_image.pane === 1 ? { decision: "reject", reason: "The thumb is on the left side again." } : { decision: "accept" }));
    // Two images a pane and no more; what is left stays open.
    expect(getRound(s.runId, s.reviewId)!.tickets).toHaveLength(9);
    expect(ledgerLite(s.runId).filter((e) => e.status === "open").map((e) => e.message)).toEqual(["Thumb on the wrong side"]);
  });

  it("a pane that keeps being rejected learns from every try, over all rounds, and goes on from a nearly right image", () => {
    // The live run's S9-13: nine images, each rejected for something else.
    const s = closed();
    resume(s, { more_rounds: 3, trial_panes: [3] });
    timer();
    const points = "- One raised rail in front of Alex, past the chair.";
    arbitrate(s, () => ({ decision: "drawing", must_change: points }));
    const brief = () => s.host.sent[s.host.sent.length - 1].text;
    const checks = (off: string[] = []) => Object.fromEntries(["figure", "rests", "sides", "depth", "set", "kept"].map((k) => [k, { ok: !off.includes(k), saw: "as in the block picture" }]));
    const judge = (extra: { reason: string } & Record<string, unknown>) => {
      const me = arb(s);
      const c = ok("sbr_arbiter_next", {}, me).case;
      expect(c.kind).toBe("fix_image");
      for (const x of [{ pane: 3 }, { pane: 3, fix: c.fix_image.ticket }, { pane: 3, guide: c.fix_image.ticket }]) ok("sbr_pane_image", x, me);
      return { c, me, say: { case_id: c.case_id, evidence: c.evidence, decision: "reject", ...extra } };
    };

    const one = handIn(s);
    const a = judge({ reason: "The rail is far too low in this image." });
    ok("sbr_arbiter_decide", a.say, a.me);
    // Second try of the round: told why, from the block picture again.
    expect(desk(s).t).toMatchObject({ again: "The rail is far too low in this image." });
    expect(desk(s).t.start).toBeUndefined();
    expect(brief()).toContain("PAINT OVER THE SET PLAN");
    const two = handIn(s);
    const b = judge({ reason: "The red strip is on the left arm; it belongs on the right.", nearly_right: true });
    // Nearly right is a claim about the layout, and has to be shown.
    expect(err("sbr_arbiter_decide", b.say, b.me)).toContain("checks.rests must be ok");
    expect(err("sbr_arbiter_decide", { ...b.say, checks: checks(["depth"]) }, b.me)).toContain("checks.depth must be ok");
    ok("sbr_arbiter_decide", { ...b.say, checks: checks(["figure"]) }, b.me);
    // The second was nearly right: a third image in the same round, an edit of it.
    const third = desk(s);
    expect(third.t).toMatchObject({ start: { ticket: two, why: b.say.reason }, before: ["The rail is far too low in this image."] });
    expect(brief()).toContain("EDIT THAT IMAGE");
    expect(brief()).toContain(`/fixes/${two}.png`);
    expect(brief()).toContain("- The rail is far too low in this image.");
    expect(brief()).toContain(points);
    expect(brief()).not.toContain("PAINT OVER THE SET PLAN");
    // Only what changed goes into the image that is edited (1.25.15).
    expect(brief()).toContain("put ONLY WHAT CHANGED into the pane");
    const gen = { ticket_id: third.t.id, generated: ".peckboard/generated-images/a.png" };
    expect(err("sbr_fix_proposed", gen, third.sid)).toContain("area is required on an edit ticket");
    expect(err("sbr_fix_proposed", { ...gen, area: [[10, 10, 500, 60]] }, third.sid)).toContain("[10, 10, 500, 60] is none");
    const put = ok("sbr_fix_proposed", { ...gen, area: [[10, 10, 60, 50]] }, third.sid);
    expect(put.command).toContain(`/fixes/${two}.png`);
    expect(put.command).toContain("a.png");
    expect(put.command).toMatch(/rectangle 12,12 57,47|drawbox=x=12:y=12/);
    expect(desk(s).t.status).toBe(third.t.status);
    // The rejected image itself is no answer; the edit needs no new pose.
    const again = `.storyboards/${s.runId}/fixes/${third.t.id}.png`;
    s.host.files[again] = s.host.files[`.storyboards/${s.runId}/fixes/${two}.png`];
    expect(err("sbr_fix_proposed", { ticket_id: third.t.id, path: again }, third.sid)).toContain("the image that was rejected, unchanged");
    const edit = (salt: string) => {
      const { sid, t } = desk(s);
      const path = `.storyboards/${s.runId}/fixes/${t.id}.png`;
      s.host.files[path] = png(100, 80, salt);
      ok("sbr_fix_proposed", { ticket_id: t.id, path }, sid);
      ended(sid);
      return t.id;
    };
    edit("edit 1");
    // The arbiter knows what it was made from, and still compares with the plan.
    const c = judge({ reason: "The chair has moved to the left edge." });
    expect(c.c.fix_image).toMatchObject({ edit_of: expect.stringContaining(two), expected: expect.any(String) });
    ok("sbr_arbiter_decide", c.say, c.me);
    // Not a fourth one.
    timer();
    expect(run(s.runId)).toMatchObject({ status: "needs-owner", trial: null });
    // Rejected images never become the pane's drawing.
    const first = getRound(s.runId, s.reviewId)!.tickets.find((t) => t.id === one)!;
    expect(getPanes(s.runId, run(s.runId).sb_rev)[3].image).toBe(first.orig_sha);

    // The next round, another day: it goes on from the second image still.
    vi.setSystemTime(Date.now() + 3_600_000);
    resume(s, { more_rounds: 3, trial_panes: [3] });
    timer();
    arbitrate(s, () => ({ decision: "drawing", must_change: points }));
    expect(desk(s).t).toMatchObject({ start: { ticket: two }, again: "The chair has moved to the left edge." });
    expect(brief()).toContain("- The chair has moved to the left edge.");
    edit("edit 2");
    const d = judge({ reason: "The chair is still at the left edge." });
    ok("sbr_arbiter_decide", d.say, d.me);

    // Two edits of it failed: the next try starts from nothing, and still
    // knows all that went wrong. It never stops trying.
    const fifth = desk(s).t;
    expect(fifth.start).toBeUndefined();
    expect(fifth.hint).toBeDefined();
    expect(fifth).toMatchObject({ again: "The chair is still at the left edge.", before: ["The chair has moved to the left edge.", b.say.reason, "The rail is far too low in this image."] });
    expect(brief()).toContain("PAINT OVER THE SET PLAN");
    expect(brief()).toContain("none of it may come back");
    // Once the drawing changes, the old tries say nothing about it any more.
    handIn(s);
    const e = judge({ decision: "accept", reason: "All of it is where the plan has it.", checks: checks() });
    ok("sbr_arbiter_decide", e.say, e.me);
    const now = getPanes(s.runId, run(s.runId).sb_rev)[3].image!;
    expect(now).not.toBe(first.orig_sha);
    const past = (sha: string) => learned(run(s.runId), listRounds(s.runId), first.label, 3, sha, false);
    expect(past(first.orig_sha).again).toBe("The chair is still at the left edge.");
    expect(past(now)).toEqual({});

    // That drawing is good: what is still off in it is EDITED, never painted anew from the blocks.
    const edit3 = (asks: any[]) => editOfCurrent(run(s.runId), listRounds(s.runId), first.label, 3, { sha: now, path: "now.png" }, asks);
    const scale = { ledger_id: "SB-F900", role: "scale", severity: "MAJOR", message: "The ring is too small.", fix: "A fifth larger.", box: BOX } as any;
    expect(edit3([scale])).toMatchObject({ start: { current: true, sha: now, path: "now.png", why: "The ring is too small. FIX: A fifth larger." }, pose: { figures: [expect.objectContaining({ name: "Alex" })] } });
    // Nor when a small patch was put into it since.
    const rounds = listRounds(s.runId);
    const made = rounds.flatMap((r) => r.tickets).find((x) => x.proposal?.sha === now)!;
    const patch = { ...made, id: "FX-patch-3", whole: undefined, mock: undefined, pose: undefined, orig_sha: now, proposal: { ...made.proposal!, sha: "patched" } } as any;
    const patched = [...rounds, { ...rounds[0], tickets: [patch] }] as any;
    expect(editOfCurrent(run(s.runId), patched, first.label, 3, { sha: "patched", path: "patched.png" }, [scale])).toMatchObject({ start: { current: true, path: "patched.png" } });
    // An old drawing that was never painted over the plan is edited when every ask says so.
    const old = (asks: any[]) => editOfCurrent(run(s.runId), listRounds(s.runId), first.label, 3, { sha: "ancient", path: "ancient.png" }, asks);
    expect(old([{ ...scale, role: "anatomy", fix: "EDIT: a left hand." }])).toMatchObject({ start: { current: true, path: "ancient.png", why: expect.stringContaining("a left hand") } });
    expect(old([{ ...scale, role: "anatomy", fix: "EDIT: a left hand." }, scale])).toEqual({});
    const waiting = { ...listRounds(s.runId).flatMap((r) => r.tickets).find((x) => x.label === first.label)!, whole: true, mock: true, kind: undefined, orig_sha: now, proposal: null, start: undefined, pose: undefined, asks: [{ ...scale, fix: "EDIT: a left hand." }] } as any;
    // The reminder after a turn says the same as the brief: no pose, no blocks.
    expect(fixDeskNudge(run(s.runId), { ...waiting })).not.toContain("sbr_pose");
    expect(fixDeskNudge(run(s.runId), { ...waiting, asks: [scale] })).toContain("sbr_pose");
    // So is a pane without a set plan picture (only its objects are wrong).
    expect(ticketBrief(run(s.runId), { ...waiting, mock: undefined })).toContain("EDIT THAT IMAGE");
    expect(ticketBrief(run(s.runId), { ...waiting, mock: undefined, asks: [scale] })).toContain("WHOLE PANE: redraw");
    expect(ticketBrief(run(s.runId), waiting)).toContain("EDIT THAT IMAGE");
    expect(fixDeskNudge(run(s.runId), waiting)).toContain(`otherwise edit ${waiting.start.path}`);
    // Another pose or camera is another picture, and the first drawing had no such base.
    expect(edit3([scale, { ...scale, role: "anatomy" }])).toEqual({});
    expect(edit3([scale, { ...scale, role: "anatomy", fix: "EDIT: shorten the right forearm." }])).toMatchObject({ start: { current: true } });
    expect(editOfCurrent(run(s.runId), listRounds(s.runId), first.label, 3, { sha: first.orig_sha, path: "old.png" }, [scale])).toEqual({});
    const t = { ...listRounds(s.runId).flatMap((r) => r.tickets).find((x) => x.proposal?.sha === now)!, ...edit3([scale]), asks: [scale] };
    expect(ticketBrief(run(s.runId), t)).toContain("THE PANE'S OWN DRAWING IS GOOD");
    expect(ticketBrief(run(s.runId), t)).not.toContain("PAINT OVER THE SET PLAN");
    // Not when the plan of the pane changed since.
    const env = getEnv(s.runId, run(s.runId).env_rev)!;
    putEnv({ ...env, env_rev: env.env_rev + 1, cameras: { ...env.cameras, "3": { ...env.cameras["3"], yawDeg: 12 } } } as any);
    putRun({ ...run(s.runId), env_rev: env.env_rev + 1 });
    expect(edit3([scale])).toEqual({});
  });

  it("takes a pane with nobody in the shot, however dark its set is", () => {
    const s = closed();
    resume(s, { more_rounds: 2, trial_panes: [3] });
    timer();
    arbitrate(s, () => ({ decision: "drawing", must_change: "- Oven right." }));
    const { sid, t } = desk(s);
    expect(ok("sbr_pose", { ticket_id: t.id, figures: [], absent: ["ALEX"] }, sid)).toMatchObject({ ready: true, problems: [] });
    // What was painted before the pose was on record can still be handed in.
    const path = `.storyboards/${s.runId}/fixes/${t.id}.png`;
    s.host.files[path] = png(100, 80, "painted before");
    ok("sbr_fix_proposed", { ticket_id: t.id, path }, sid);
    expect(getRound(s.runId, s.reviewId)!.tickets.find((x) => x.id === t.id)!.status).toBe("proposed");
  });

  it.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)("writes files and commands that ffmpeg turns into the right pixels", () => {
    const s = closed();
    resume(s, { more_rounds: 2 });
    timer();
    arbitrate(s, () => ({ decision: "drawing", must_change: "- Oven right." }));
    const dir = mkdtempSync(join(process.cwd(), "tmp-ffmpeg-"));
    const rgb = (file: string) => execFileSync("ffmpeg", ["-loglevel", "error", "-i", file, "-vf", "format=rgb24", "-f", "rawvideo", "-"], { cwd: dir, maxBuffer: 1e8 });
    const sh = (command: string) => execFileSync("sh", ["-c", command], { cwd: dir, stdio: "pipe" });
    try {
      const work = `.storyboards/${s.runId}`;
      mkdirSync(join(dir, work, "guides"), { recursive: true });
      mkdirSync(join(dir, work, "fixes"), { recursive: true });
      const save = () => Object.entries(s.host.texts).forEach(([p, text]) => p.endsWith(".xpm") && writeFileSync(join(dir, p), text));
      const { sid, t } = desk(s);
      const posed = ok("sbr_pose", { ticket_id: t.id, ...HAND_POSE }, sid);
      save();
      mkdirSync(join(dir, t.orig_path, ".."), { recursive: true });
      sh(`ffmpeg -loglevel error -f lavfi -i color=c=0x204060:s=${t.width}x${t.height} -frames:v 1 ${t.orig_path}`);
      sh(posed.next.match(/`(ffmpeg [^`]*)`/)[1]);
      const plate = rgb(posed.plate);
      expect(new Set(Array.from({ length: plate.length / 3 }, (_, i) => plate.subarray(i * 3, i * 3 + 3).toString("hex"))).size).toBeGreaterThan(3);
      // A white painting put back through the area: white there, the pane's own
      // pixels everywhere else.
      sh("ffmpeg -loglevel error -f lavfi -i color=c=white:s=1600x1280 -frames:v 1 painted.png");
      const back = ok("sbr_fix_proposed", { ticket_id: t.id, generated: "painted.png" }, sid);
      sh(back.command);
      const out = rgb(back.command.split(" ").pop());
      let lit = 0;
      let same = 0;
      for (let i = 0; i < out.length; i += 3) {
        if (out[i] > 240 && out[i + 1] > 240 && out[i + 2] > 240) lit++;
        else if (Math.abs(out[i] - 0x20) < 8 && Math.abs(out[i + 1] - 0x40) < 8 && Math.abs(out[i + 2] - 0x60) < 8) same++;
      }
      expect(lit).toBeGreaterThan(20);
      expect(same).toBeGreaterThan((out.length / 3) * 0.4);
      handIn(s);

      const block = desk(s);
      const base = ok("sbr_pose", { ticket_id: block.t.id, figures: [STANDS] }, block.sid);
      save();
      sh(base.next.match(/`(ffmpeg [^`]*)`/)[1]);
      expect(readFileSync(join(dir, base.base)).readUInt32BE(16)).toBe(block.t.width);
      expect(rgb(base.base).length).toBe(block.t.width * block.t.height * 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("chosen panes are fixed and the run finishes by itself; finish alone ends a run that waits after a trial", () => {
    const s = closed();
    expect(err("sbr_resume", { run_id: s.runId, only_panes: [1] }, USER)).toContain("only_panes needs more_rounds");
    expect(err("sbr_resume", { run_id: s.runId, more_rounds: 1, only_panes: [1], trial_panes: [1] }, USER)).toContain("not both");
    expect(err("sbr_resume", { run_id: s.runId, more_rounds: 1, finish: true }, USER)).toContain("finish makes no more fixes");
    const dry = ok("sbr_resume", { run_id: s.runId, more_rounds: 1, only_panes: [1] }, USER);
    expect(dry).toMatchObject({ would_change: { only_panes: [1] }, notes: expect.stringContaining("Nobody is waited for") });
    // The token is for these panes, not for others.
    expect(err("sbr_resume", { run_id: s.runId, more_rounds: 1, only_panes: [3], dry_run: false, confirm: dry.confirm }, USER)).toBeTruthy();
    const lastReview = (who: string, x: Auto = s) => {
      const r = run(x.runId);
      expect(r).toMatchObject({ status: "reviewing", closing: { final_review_id: expect.any(String) } });
      const last = getReview(x.runId, r.closing!.final_review_id!)!;
      expect(last).toMatchObject({ kind: "final", status: "running", scope: [0, 1, 2, 3, 4, 5, 6] });
      for (const role of Object.keys(last.roles)) reviewAs(last.id, role, { sessionId: `${who}-${role}` });
      timer();
      expect(run(x.runId).status).toBe("closed");
    };
    resume(s, { more_rounds: 1, only_panes: [1] });
    timer();
    expect(getRound(s.runId, s.reviewId)!.tickets.filter((t) => t.status !== "rejected").map((t) => t.pane)).toEqual([1]);
    handIn(s);
    arbitrate(s, () => ({ decision: "accept" }));
    timer();
    timer();
    lastReview("a");

    // A trial waits; finish ends it, with a last review because a pane changed.
    const w = closed();
    resume(w, { more_rounds: 2, trial_panes: [1] });
    timer();
    handIn(w);
    arbitrate(w, () => ({ decision: "accept" }));
    timer();
    expect(run(w.runId).status).toBe("needs-owner");
    const sent = ok("sbr_resume", { run_id: w.runId, finish: true }, USER);
    expect(sent).toMatchObject({ would_change: { finish: true }, notes: expect.stringContaining("NO MORE FIXES") });
    resume(w, { finish: true });
    timer();
    lastReview("b", w);
  });

  it("a trial works a few panes, waits for the owner, and the full round follows", () => {
    const s = closed();
    expect(err("sbr_resume", { run_id: s.runId, more_rounds: 2, trial_panes: [99] }, USER)).toContain("pane indexes from 0 to 6");
    const dry = ok("sbr_resume", { run_id: s.runId, more_rounds: 2, trial_panes: [1] }, USER);
    expect(dry).toMatchObject({ would_change: { more_rounds: 2, trial_panes: [1] }, notes: expect.stringContaining("panes 1 only, then the run pauses") });
    resume(s, { more_rounds: 2, trial_panes: [1] });
    timer();
    expect(getRound(s.runId, s.reviewId)!.tickets.filter((t) => t.status !== "rejected").map((t) => t.pane)).toEqual([1]);
    handIn(s);
    arbitrate(s, () => ({ decision: "accept" }));
    timer();
    expect(run(s.runId)).toMatchObject({ status: "needs-owner", trial: null, owner_reason: expect.stringContaining("trial on panes 1") });
    timer();
    expect(run(s.runId).status).toBe("needs-owner");
    expect(run(s.runId).extension).toMatchObject({ routed: [], counts: [] });

    resume(s, { more_rounds: 2 });
    timer();
    arbitrate(s, () => ({ decision: "drawing" }));
    const round = getRound(s.runId, s.reviewId)!;
    expect(round.status).toBe("working");
    expect(round.tickets.filter((t) => t.status === "queued" || t.status === "briefed").map((t) => t.pane)).toEqual([3, 5]);
    expect(run(s.runId).extension!.routed).toEqual([s.reviewId]);
  });

  it("the anatomy reviewer's own pose reaches the ticket, and only for its finding", () => {
    const s = seedAuto({ fixModel: null, roles: ["anatomy", "environment"] });
    const a = { sessionId: "r-a" };
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, a);
    ok("sbr_pane_start", { pane: 1 }, a);
    const f = ok("sbr_finding", { pane: 1, severity: "MAJOR", message: "Thumb on the wrong side", fix: "Swap it", box: BOX }, a);
    const id = f.finding?.ledger_id ?? f.ledger_id;
    expect(ok("sbr_pose", { ledger_id: id, ...HAND_POSE }, a)).toMatchObject({ saved: true, pane: 1 });
    expect(err("sbr_pose", { ledger_id: "SB-F999", ...HAND_POSE }, a)).toContain("not a ledger entry");
    // Measuring what is drawn: the live run's S9-25 had an arm a third too long.
    const drawn = (x: number) => ({ pane: 2, figures: [{ height: 1.167, joints: { r_shoulder: [0.4, 0.4], r_elbow: [0.4 + x / 2, 0.4], r_wrist: [0.4 + x, 0.4] }, depth: { r_elbow: "front", r_wrist: "front" }, parts: ["r_arm"] }] });
    expect(ok("sbr_pose", drawn(0.4), a)).toMatchObject({ measured: true, too_long: [expect.stringContaining("r_elbow"), expect.stringContaining("r_wrist")] });
    expect(ok("sbr_pose", drawn(0.28), a)).toMatchObject({ measured: true, too_long: [] });
    ok("sbr_brief", { review_id: s.reviewId, role: "environment" }, { sessionId: "r-e" });
    expect(err("sbr_pose", { ledger_id: id, ...HAND_POSE }, { sessionId: "r-e" })).toContain("anatomy reviewer");
    expect(s.host.docs[`guide/${s.runId}:pose:${id}`]).toMatchObject({ pane: 1, by_session: "r-a" });
  });

  it("looking at a mock never makes an outside session part of the run, and tries a camera without saving it", () => {
    const s = closed();
    const chat = { sessionId: "chat" };
    const before = JSON.stringify(s.host.docs);
    const got = ok("sbr_set_mock", { run_id: s.runId, pane: 3, camera: { yawDeg: 200 } }, chat);
    expect(got).toMatchObject({ env_rev: 1, tried: expect.any(String), camera: { yawDeg: 200, x: 20.6 } });
    expect(JSON.stringify(s.host.docs)).toBe(before);
    expect(err("sbr_set_mock", { run_id: s.runId, pane: 2 }, chat)).toContain("has no camera");
    expect(err("sbr_set_mock", { run_id: s.runId, pane: 3, positions: { BO: { x: 1 } } }, chat)).toContain("not a character");
  });

  it("changes a shot row's words without an image", () => {
    const s = closed();
    resume(s, { more_rounds: 2 });
    const r = run(s.runId);
    putShotPlan(s.runId, 1, [{ id: "S4-06", beat: "b", action: "Mara turns.", shot: "MS", cast: [], props: [], dialogue: [] } as any]);
    // As a write run with a coverage finding would stand before its round.
    putRun({ ...r, mode: "write", shot_plan_rev: 1, extension: { ...r.extension!, routed: [] } });
    const id = byMsg(s, "Lamp is lit").id;
    const key = Object.keys(s.host.docs).find((k) => k.startsWith("ledger/") && (s.host.docs[k] as any)?.id === id);
    expect(key).toBeDefined();
    const out = decideWords(run(s.runId), 5, [id], "words", "Mara turns. She curses under her breath.", [], "The manuscript has her curse aloud.", "arb-1");
    expect(out).toMatchObject({ settled: [id] });
    expect(getShotPlan(s.runId, 2)![0].action).toContain("curses");
    expect(getLedgerEntry(s.runId, id)!.status).toBe("fixed");
    expect(run(s.runId).shot_plan_rev).toBe(2);
    expect(wordCases(run(s.runId))).toEqual([]);
  });
});
