// Object sheets and the objects reviewer (src/objects.ts; docs/WRITER.md,
// Object Sheets), through the real dispatch.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetChecks } from "../src/autopilot";
import { CORE_ROLES } from "../src/core";
import { getRound, ticketBrief } from "../src/fixdesk";
import { checksOf } from "../src/guides";
import { itemsInView, objectsDoc, objectsIn, sheetChangedSince, statesAt } from "../src/objects";
import { ledgerLite } from "../src/records";
import { getEnv, listReviews, putEnv, putRun } from "../src/store";
import { type EnvModel, REVIEWER_ROLES, emptyEnv } from "../src/types";
import { runHost, setHandlers } from "./fakeHost";
import { commitLooks } from "./looksSeed";
import { type Auto, BOX, FIX_MODEL, USER, arbitrate, ended, err, get, ok, png, reviewAs, run, seedAuto, timer, triage } from "./autoSeed";

beforeEach(() => {
  forgetChecks();
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
});
afterEach(() => void vi.useRealTimers());

/// A galley with an oven, two crates of one design and an opening, seen by the
/// cameras of panes 2 and 3; pane 4 looks away.
function galley(runId: string): EnvModel {
  const item = (id: string, name: string, x: number, y: number) => ({ id, name, room: "G", x, y, w: 0.7, d: 0.7, h: 0.8, rotationDeg: 0, source: "S7", provisional: false, positionsByPane: null });
  const cam = { x: 2, y: 6, z: 1.4, yawDeg: -90, pitchDeg: -8, fovDeg: 60, aspect: 1.778 };
  return {
    ...emptyEnv(runId, 1, "2026-12-30T00:00:00.000Z"),
    committed: true,
    rooms: [{ id: "G", name: "Galley", x: 0, y: 0, w: 8, h: 8, level: 0 }],
    walls: [{ id: "W1", x1: 0, y1: 0, x2: 8, y2: 0, height: 3 }, { id: "W2", x1: 4, y1: 0, x2: 4, y2: 8, height: 3 }],
    items: [item("OVEN", "Electric oven", 2, 1), item("CRATE-1", "Supply crate", 1, 2), item("CRATE-2", "Supply crate", 3, 2), item("HOLE", "Hull breach", 2, 0.4), item("FAR", "Lathe", 6, 1)],
    cameras: { "2": cam, "3": { ...cam, x: 2.4 }, "4": { ...cam, yawDeg: 90 } },
  } as EnvModel;
}

/// A closed run with one finding on pane 3, reopened for more rounds.
function reopened(): Auto {
  const s = seedAuto({ fixModel: null, roles: ["anatomy", "environment", "objects"] });
  reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" });
  reviewAs(s.reviewId, "environment", { sessionId: "r-e" }, { 3: [{ message: "The oven is on the wrong side" }] });
  reviewAs(s.reviewId, "objects", { sessionId: "r-o" });
  triage(s, s.reviewId, { sessionId: "fr-1" }, () => ({ status: "open" }));
  ended("fr-1");
  expect(run(s.runId).status).toBe("closed");
  putEnv(galley(s.runId));
  const r = run(s.runId);
  putRun({ ...r, env_rev: 1, converter: "ffmpeg", settings: { ...r.settings, fix_model: FIX_MODEL } } as any);
  vi.setSystemTime(Date.now() + 60_000);
  const args = { run_id: s.runId, more_rounds: 2 };
  const dry = ok("sbr_resume", args, USER);
  ok("sbr_resume", { ...args, dry_run: false, confirm: dry.confirm }, USER);
  timer();
  // The arbiter says first whether the plan or the drawing is wrong.
  arbitrate(s, () => ({ decision: "drawing" }));
  timer();
  return s;
}

const job = (s: Auto) => run(s.runId).object_job!;
const curator = (s: Auto) => ({ sessionId: job(s).curator! });
const painter = (s: Auto) => ({ sessionId: job(s).painter! });
const said = (s: Auto, sid: string) => s.host.sent.filter((m) => m.session_id === sid).map((m) => m.text);

const OBJECTS = [
  { id: "OVEN", name: "Electric oven", items: ["OVEN"], looks: "Boxy, one door with a round window, four knobs.", best_pane: 3 },
  { id: "CRATE", name: "Supply crate", items: ["CRATE-1", "CRATE-2"], looks: "Ribbed box with two latches." },
];

function name(s: Auto): void {
  const sid = curator(s);
  ok("sbr_object_set", { objects: OBJECTS, not_needed: ["HOLE", "FAR"] }, sid);
  ended(sid);
}

function paint(s: Auto, tag = "a"): string {
  const id = job(s).current!;
  const sid = painter(s);
  const v = objectsDoc(s.runId).rows.find((r) => r.id === id)!.versions.length + 1;
  const path = `.storyboards/${s.runId}/objects/${id}-v${v}.jpg`;
  s.host.files[path] = png(900, 600, `${id} ${v} ${tag}`);
  ended(sid); // the image turn
  ok("sbr_object_image", { object_id: id, path }, sid);
  ended(sid);
  return id;
}

describe("the objects reviewer", () => {
  it("is a core reviewer with a brief of its own", () => {
    expect(REVIEWER_ROLES).toContain("objects");
    expect(CORE_ROLES).toContain("objects");
    const s = seedAuto({ roles: ["objects"] });
    const b = ok("sbr_brief", { review_id: s.reviewId, role: "objects" }, { sessionId: "r-o" });
    expect(b.instructions).toContain("Every deviation from the sheet is a");
    expect(b).toMatchObject({ object_sheets: [], objects_note: expect.stringContaining("No object has a sheet yet") });
  });
});

describe("a storyboard that is written", () => {
  it("has its object sheets before the artist draws the first pane, and draws from them", () => {
    const host = runHost({}, {}, {});
    const models = (host.handlers.peckboard_list_models as any)().models;
    host.handlers.peckboard_list_models = () => ({ models: [...models, { id: FIX_MODEL, display_name: "Codex", provider: "codex", account_id: null, thinking: true, tier: 4 }] });
    setHandlers(host.handlers);
    const id = ok("sbr_start", { folder_id: "f1", title: "Ch1", mode: "write", source: { path: "ch1.docx" }, artist_model: FIX_MODEL, settings: { roles: ["anatomy", "objects"] } }, USER).run.id;
    const s = { host, runId: id } as unknown as Auto;
    const text = "Mara keys the airlock and warms the oven.";
    host.texts[`.storyboards/${id}/manuscript.md`] = text;
    ok("sbr_manuscript_set", { run_id: id, path: `.storyboards/${id}/manuscript.md`, chars: text.length });
    const row = (n: number) => ({ id: `S1-0${n}`, beat: "Beat", manuscript_span: { start: 0, end: 10 }, shot: "MS", cast: ["mara"], dialogue: [], action: "Mara at the oven", prompt: "Draw it" });
    ok("sbr_shot_plan_set", { run_id: id, panes: [row(1), row(2)] });
    const env = galley(id);
    putEnv({ ...env, characters: [{ id: "mara", name: "Mara", heightM: 1.7, colour: "#ff8fb1" }], cameras: { "0": env.cameras["3"], "1": env.cameras["4"] } });
    putRun({ ...run(id), env_rev: 1 } as any);
    commitLooks(id);
    expect(ok("sbr_draw_start", { run_id: id, converter: "ffmpeg" })).toMatchObject({ artist_session_id: null, next: expect.stringContaining("One reference picture per object is made first") });
    expect(err("sbr_draw_start", { run_id: id })).toContain("the object sheets are being made");
    expect(job(s)).toMatchObject({ stage: "list", first: true });
    expect(said(s, job(s).curator!)[0]).toContain("Nothing is drawn yet");
    timer();
    ok("sbr_object_set", { objects: [{ ...OBJECTS[0], best_pane: 0 }], not_needed: ["CRATE-1", "CRATE-2", "HOLE", "FAR"] }, curator(s));
    ended(curator(s));
    paint(s);
    expect(run(id).artist_session_id).toBeFalsy();
    ok("sbr_object_set", { object_id: "OVEN", accept: true, why: "One door, four knobs." }, curator(s));
    ended(curator(s));
    const r = run(id);
    expect(r).toMatchObject({ object_job: null, phase: "drawing" });
    const brief = said(s, r.artist_session_id!)[0];
    expect(brief).toContain("Pane 1 of 2: S1-01");
    expect(brief).toContain(`- Electric oven: .storyboards/${id}/objects/OVEN-v1.jpg`);
    expect(objectsDoc(id).fresh).toEqual([]);
  });
});

describe("the state of the set", () => {
  it("comes from the plan for each pane, carried on from the last change, without rows of other panes and numbers", () => {
    const env = {
      ...galley("r"),
      setStates: [
        { id: "DISPLAY", label: "Console", motivatedBy: "Authentication", valuesByPane: { "1": "Idle blue.", "4": "Palm prompt." } },
        { id: "FRAMING", label: "Framing", motivatedBy: "Apply only to named pane, no carryover.", valuesByPane: { "2": "Slab ends at 55%." } },
        { id: "XYZ", label: "Centres", motivatedBy: null, valuesByPane: { "0": "[[40,-6,0.7]]" } },
      ],
    } as EnvModel;
    expect(statesAt(env, 0)).toEqual([]);
    expect(statesAt(env, 2)).toEqual(["Console: Idle blue.", "Framing: Slab ends at 55%."]);
    expect(statesAt(env, 3)).toEqual(["Console: Idle blue."]);
    expect(statesAt(env, 6)).toEqual(["Console: Palm prompt."]);
  });
});

describe("object sheets", () => {
  it("knows roughly what a camera has in view, walls and all", () => {
    const env = galley("r");
    const ids = (p: number) => itemsInView(env, p).map((v) => v.id).sort();
    expect(ids(3)).toEqual(["CRATE-1", "CRATE-2", "HOLE", "OVEN"]);
    expect(ids(4)).toEqual([]);
    expect(ids(0)).toEqual([]);
  });

  it("are named, painted and checked before a round paints; then every pane they are in is looked at, and painted from them", () => {
    const s = reopened();
    expect(job(s)).toMatchObject({ stage: "list", first: false });
    expect(getRound(s.runId, s.reviewId)?.status).not.toBe("working");
    const list = said(s, job(s).curator!)[0];
    expect(list).toContain("- OVEN · Electric oven · 0.7×0.7×0.8 m (w×d×h) · room G · in view of 2 panes");
    expect(list).toContain("Things of ONE DESIGN are one object");

    // What it leaves out is asked for.
    const c = curator(s);
    expect(err("sbr_object_set", { objects: [{ ...OBJECTS[0], items: ["SOFA"] }] }, c)).toContain("'SOFA' is not an item of the set plan");
    expect(ok("sbr_object_set", { objects: [OBJECTS[0]] }, c).items_left).toEqual(["CRATE-1", "CRATE-2", "HOLE", "FAR"]);
    ended(c);
    expect(said(s, c.sessionId).pop()).toContain("CRATE-1, CRATE-2, HOLE, FAR");
    ok("sbr_object_set", { objects: [OBJECTS[1]], not_needed: ["HOLE", "FAR"] }, c);
    ended(c);

    // One sheet per object, from the pane that has it right.
    expect(job(s)).toMatchObject({ stage: "draw", current: "OVEN" });
    expect(s.host.sessions.find((x: any) => String(x.input.name).startsWith("Storyboard object artist"))!.input.model).toBe(FIX_MODEL);
    const first = said(s, job(s).painter!)[0];
    expect(first).toContain("Boxy, one door with a round window");
    expect(first).toContain("Pane 3 (S4-04) has it right: boards/ch4/S4-04.png");
    expect(err("sbr_object_image", { object_id: "CRATE", path: "x.jpg" }, painter(s))).toContain("you were briefed on is OVEN");
    paint(s);
    expect(job(s).current).toBe("CRATE");
    // The same file for another object is not its sheet.
    s.host.files[`.storyboards/${s.runId}/objects/CRATE-v1.jpg`] = png(900, 600, "OVEN 1 a");
    expect(err("sbr_object_image", { object_id: "CRATE", path: `.storyboards/${s.runId}/objects/CRATE-v1.jpg` }, painter(s))).toContain("the sheet of OVEN already");
    paint(s);

    // Somebody who painted none of them accepts them; a rejected one comes again.
    expect(job(s).stage).toBe("check");
    expect(objectsIn(run(s.runId), 3)).toEqual([]);
    const k = curator(s);
    expect(ok("sbr_object", { id: "OVEN" }, k)).toMatchObject({ status: "drawn", _image_mime: "image/jpeg" });
    ok("sbr_object_set", { object_id: "OVEN", accept: false, why: "It has three knobs, not four." }, k);
    ok("sbr_object_set", { object_id: "CRATE", accept: true, why: "The ribbed box with both latches." }, k);
    ended(k);
    expect(job(s)).toMatchObject({ stage: "draw", current: "OVEN" });
    expect(said(s, job(s).painter!).pop()).toContain("- It has three knobs, not four.");
    paint(s);
    ok("sbr_object_set", { object_id: "OVEN", accept: true, why: "Four knobs, round window." }, curator(s));
    ended(curator(s));
    expect(run(s.runId).object_job).toBeNull();
    expect(objectsIn(run(s.runId), 3).map((o) => o.id).sort()).toEqual(["CRATE", "OVEN"]);

    // The objects reviewer alone looks at the panes they are in.
    timer();
    const all = listReviews(run(s.runId));
    const rv = all[all.length - 1];
    expect(rv).toMatchObject({ kind: "change", stage: "objects", status: "running", scope: [2, 3] });
    expect(Object.keys(rv.roles)).toEqual(["objects"]);
    const me = { sessionId: "r-o2" };
    const b = ok("sbr_brief", { review_id: rv.id, role: "objects" }, me);
    expect(b.objects_in_pane.map((x: any) => [x.pane, [...x.objects].sort()])).toEqual([[2, ["CRATE", "OVEN"]], [3, ["CRATE", "OVEN"]]]);
    const sheet = b.object_sheets.find((o: any) => o.id === "OVEN").sheet;
    expect(sheet).toMatch(/OVEN-v2\.jpg$/);
    ok("sbr_pane_start", { pane: 2 }, me);
    const f = { pane: 2, severity: "MAJOR", message: "OVEN: two knobs where the sheet has four", fix: "Four knobs", box: BOX };
    expect(err("sbr_finding", { ...f, example: { kind: "picture", note: "The oven", file: "elsewhere.jpg" } }, me)).toContain("example.file must be");
    reviewAs(rv.id, "objects", me, { 2: [{ message: f.message, box: BOX, example: { kind: "picture", note: "The oven as it is", file: sheet } } as any] });
    const id = ledgerLite(s.runId).find((e) => e.role === "objects")!.id;
    triage(s, rv.id, { sessionId: "fr-2" }, () => ({ status: "open" }));
    ended("fr-2");
    timer();

    // The deviation and the old finding are painted in one round, from the sheets.
    const round = getRound(s.runId, rv.id)!;
    expect(round.status).toBe("working");
    expect(round.tickets.map((t) => t.pane)).toEqual([2, 3]);
    expect(round.tickets[0].asks.map((a) => a.ledger_id)).toEqual([id]);
    for (const t of round.tickets) {
      const brief = ticketBrief(run(s.runId), t);
      expect(brief).toContain("OBJECT SHEETS");
      expect(brief).toContain("THE SHEET SHOWS THE OBJECT, NOT THE MOMENT");
      expect(brief).toContain(sheet);
    }
    const whole = round.tickets.find((t) => t.whole && t.mock)!;
    expect(checksOf(whole).map((q) => q.key)).toContain("objects");
    expect(get("/run", `id=${s.runId}&part=objects`)).toMatchObject({
      working: null,
      objects: [{ id: "OVEN", status: "approved", panes: ["S4-03", "S4-04"], versions: [{ v: 1, why: "It has three knobs, not four." }, { v: 2, why: "" }] }, { id: "CRATE", items: 2 }],
    });
  });

  it("goes on without a sheet nobody can paint, and without a curator that stays silent", () => {
    const s = reopened();
    name(s);
    // The image tool refuses the oven.
    ok("sbr_object_image", { object_id: "OVEN", refused: "policy" }, painter(s));
    ended(painter(s));
    // The painter never hands in the crate: nudged, replaced, given up.
    for (let k = 0; k < 12 && run(s.runId).object_job; k++) ended(painter(s));
    expect(run(s.runId).object_job).toBeNull();
    expect(objectsDoc(s.runId).rows.map((r) => r.status)).toEqual(["failed", "failed"]);
    expect(run(s.runId).status).toBe("reviewing");

    const t = reopened();
    for (let k = 0; k < 12 && run(t.runId).object_job; k++) ended(curator(t));
    expect(run(t.runId).object_job).toBeNull();
    expect(run(t.runId).status).toBe("reviewing");
  });

  it("lets a wrong description be corrected; the sheet is painted again and old findings against it may be settled", () => {
    const s = reopened();
    name(s);
    paint(s);
    paint(s);
    for (const o of ["OVEN", "CRATE"]) ok("sbr_object_set", { object_id: o, accept: true, why: "It is that very object." }, curator(s));
    ended(curator(s));
    timer();
    const all = listReviews(run(s.runId));
    const rv = all[all.length - 1];
    const me = { sessionId: "r-o3" };
    ok("sbr_brief", { review_id: rv.id, role: "objects" }, me);
    // Other words without a reason correct nothing.
    ok("sbr_object_set", { objects: [{ id: "OVEN", name: "Electric oven", looks: "Two knobs." }] }, me);
    expect(objectsDoc(s.runId).rows[0]).toMatchObject({ status: "approved", looks: OBJECTS[0].looks });
    ok("sbr_object_set", { objects: [{ id: "CRATE", name: "Supply crate", looks: "Ribbed box, two latches, four feet.", keep_sheet: true }], why: "The feet were not named." }, me);
    expect(objectsDoc(s.runId).rows[1]).toMatchObject({ status: "approved", looks: "Ribbed box, two latches, four feet." });
    vi.setSystemTime(Date.now() + 1000);
    ok("sbr_object_set", { objects: [{ id: "OVEN", name: "Electric oven", looks: "Boxy, a sliding door, four knobs." }], why: "The set plan has a sliding door." }, me);
    expect(objectsDoc(s.runId).rows[0]).toMatchObject({ status: "wanted", path: null, tries: 0, versions: [{ why: expect.stringContaining("sliding door") }] });
    expect(objectsIn(run(s.runId), 3).map((o) => o.id)).toEqual(["CRATE"]);
    const then = rv.started_at;
    expect(sheetChangedSince(run(s.runId), "OVEN: hinged door", then)).toBe(true);
    expect(sheetChangedSince(run(s.runId), "SB-F010: OVEN: hinged door", then)).toBe(true);
    expect(sheetChangedSince(run(s.runId), "OVEN-2: hinged door", then)).toBe(false);
    expect(sheetChangedSince(run(s.runId), "OVEN: hinged door", new Date(Date.now() + 1000).toISOString())).toBe(false);
    // The next job paints it before the round paints.
    reviewAs(rv.id, "objects", me);
    timer();
    expect(job(s)).toMatchObject({ stage: "draw", current: "OVEN" });
    // Only what was corrected changes: the painter and the curator get the old sheet.
    const brief = said(s, job(s).painter!)[0];
    expect(brief).toContain("This CORRECTS a sheet");
    expect(brief).toContain('sbr_object({ id: "OVEN", version: 1 })');
    expect(brief).not.toContain("none of it may come back");
    paint(s);
    expect(job(s).stage).toBe("check");
    expect(said(s, curator(s).sessionId).join("\n")).toContain("OVEN was CORRECTED");
    expect(said(s, job(s).painter!)[0]).toContain("a sliding door");
  });

  it("survives a new set plan: only items nobody has looked at are asked about", () => {
    const s = reopened();
    name(s);
    paint(s);
    paint(s);
    for (const o of ["OVEN", "CRATE"]) ok("sbr_object_set", { object_id: o, accept: true, why: "It is that very object." }, curator(s));
    ended(curator(s));
    const env = getEnv(s.runId, 1)!;
    putEnv({ ...env, env_rev: 2, items: [...env.items, { ...env.items[1], id: "CRATE-3", x: 2 }] });
    putRun({ ...run(s.runId), env_rev: 2, object_round: "" } as any);
    timer();
    const j = run(s.runId).object_job;
    if (j) expect(said(s, j.curator!)[0]).toContain("- CRATE-3 ·");
    expect(objectsDoc(s.runId).rows.every((r) => r.status === "approved")).toBe(true);
  });
});
