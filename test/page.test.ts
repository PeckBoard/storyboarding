// @vitest-environment happy-dom
//
// Page tests: the pure helpers and geometry, the refresh throttle, the runs
// list, the run screen against the design's scenario (test/fixtures), every
// reviewer view, review switching, scope dimming, scroll keeping across live
// refreshes, the forms and the waiver.

import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain JS page module
import { runsList } from "../page/view.js";
// @ts-expect-error plain JS page module
import { createRunView } from "../page/run.js";
// @ts-expect-error plain JS page module
import { LENS_ROLES } from "../page/lenses.js";
// @ts-expect-error plain JS page module
import { combo, newRunForm, changeDialog } from "../page/forms.js";
// @ts-expect-error plain JS page module
import { createImages } from "../page/images.js";
// @ts-expect-error plain JS page module
import { charsAt, envBounds, expShot, geoRows, normEnv, paneCam, routeHit, segHit, sideOf, angleWord } from "../page/geo.js";
// @ts-expect-error plain JS page module
import { map2d, missingItems } from "../page/map2d.js";
import {
  ago,
  clock,
  countSeverity,
  createThrottle,
  dataUrl,
  dotClass,
  isLive,
  phaseSteps,
  relTime,
  reviewBadge,
  runCount,
  runLine,
  runStatusLabel,
  runTone,
  safeModels,
  scopeLabel,
  toMs,
  // @ts-expect-error plain JS page module
} from "../page/util.js";
// @ts-expect-error fixture module
import { airlockEnv, airlockRun, ROLES, PHASES } from "./fixtures/airlock.mjs";

const ORDER = [...Array(12)].map((_, i) => i);

function run(extra: Record<string, unknown> = {}): any {
  return { ...airlockRun("change").run, ...extra };
}

describe("helpers", () => {
  it("knows which runs are live", () => {
    expect(isLive(run({ status: "intake" }))).toBe(true);
    expect(isLive(run({ status: "reviewing" }))).toBe(true);
    for (const status of ["needs-owner", "closed", "cancelled", "failed"]) expect(isLive(run({ status }))).toBe(false);
    expect(isLive(null)).toBe(false);
  });

  it("labels and tones every run status", () => {
    expect(runStatusLabel(run({ status: "needs-owner" }))).toBe("Needs you");
    expect(runTone(run({ status: "closed" }))).toBe("ok");
    expect(runTone(run({ status: "failed" }))).toBe("bad");
    expect(runTone(run({ status: "reviewing" }))).toBe("live");
    expect(runTone(run({ status: "cancelled" }))).toBe("");
  });

  it("summarises a run in one line and counts runs", () => {
    expect(runLine(run({ open_findings: 2 }))).toBe("12 panes · storyboard r13 · environment r8 · 2 open");
    expect(runCount(0)).toBe("none yet");
    expect(runCount(7)).toBe("7 runs");
  });

  it("marks the phase bar up to the current phase", () => {
    const steps = phaseSteps(run({ phase: "freeze" }), PHASES);
    expect(steps.slice(0, 4).map((s: any) => [s.id, s.done, s.on])).toEqual([
      ["intake", true, false],
      ["environment", true, false],
      ["freeze", false, true],
      ["review", false, false],
    ]);
    expect(phaseSteps(run({ phase: "nope" }), PHASES).every((s: any) => !s.done && !s.on)).toBe(true);
  });

  it("formats times", () => {
    const now = Date.parse("2026-12-12T12:00:00.000Z");
    expect(relTime(now - 240_000, now)).toBe("4 min ago");
    expect(ago("2026-12-12T11:59:48.000Z", now)).toBe("12s ago");
    expect(ago("2026-12-12T12:00:00.000Z", now)).toBe("now");
    expect(toMs("nonsense")).toBe(0);
    expect(clock("2026-12-12T12:00:00.000Z")).toMatch(/^\d\d:\d\d:\d\d$/);
  });

  it("labels a review's scope and status", () => {
    const panes = airlockRun("change").panes;
    expect(scopeLabel(ORDER, panes)).toBe("all 12 panes");
    expect(scopeLabel([3, 4, 5, 6, 7], panes)).toBe("S4-04 – S4-08 (5 panes)");
    expect(scopeLabel([0, 3, 9, 10], panes)).toBe("S4-01, S4-04, S4-10, … (4 panes)");
    expect(scopeLabel([], panes)).toBe("no panes yet");
    expect(reviewBadge({ status: "batching", seconds_left: 41, sessions: [] })).toEqual({ tone: "warn", text: "Batching · 41s" });
    expect(reviewBadge({ status: "done", kind: "change", tally: { fixed: 2, still: 1, new: 1 } })).toEqual({ tone: "bad", text: "2 fixed · 1 open · 1 new" });
    expect(reviewBadge({ status: "done", kind: "full", findings: 0 })).toEqual({ tone: "ok", text: "0 findings" });
    expect(reviewBadge({ status: "superseded" }).text).toBe("Superseded");
  });

  it("maps pane states, counts severities and never offers a Fable model", () => {
    expect(["pending", "checking", "clear", "finding", "n/a"].map(dotClass)).toEqual(["", "w", "o", "x", "na"]);
    expect(countSeverity([{ severity: "MAJOR" }, { severity: "MAJOR" }, { severity: "MINOR" }])).toEqual({ BLOCKER: 0, MAJOR: 2, MINOR: 1 });
    expect(safeModels([{ id: "claude:claude-opus-5-5" }, { id: "claude:claude-fable-5-2" }, { id: "x:y", name: "Fable" }]).map((m: any) => m.id)).toEqual(["claude:claude-opus-5-5"]);
    expect(dataUrl("image/jpeg", ["aa", "bb"])).toBe("data:image/jpeg;base64,aabb");
  });
});

describe("geometry (the design's scenario)", () => {
  const env = normEnv(airlockEnv());

  it("normalizes the model and measures it", () => {
    expect(env.rooms.length).toBe(4);
    expect(envBounds(env)).toEqual({ x: 0, y: 0, w: 30, h: 14 });
    expect(charsAt(env, 0).map((c: any) => c.name)).toEqual(["Mara", "Ilo"]);
    expect(normEnv(null)).toBe(null);
    // Missing fields get defaults rather than NaN.
    const bare = normEnv({ cameras: { 0: { x: 1, y: 2 } }, walls: [{ x1: 0, y1: 0, x2: 1, y2: 0 }] });
    expect(bare.cameras[0]).toMatchObject({ z: 1.5, fovDeg: 55, pitchDeg: 0 });
    expect(bare.walls[0].height).toBe(2.6);
  });

  it("finds the one 180° break at S4-01 → S4-02", () => {
    const sides = ORDER.map((i) => sideOf(env, i));
    const breaks = ORDER.slice(1).filter((i) => sides[i] !== sides[i - 1]);
    expect(breaks).toEqual([1]);
  });

  it("finds Ilo's route through W-12 into S4-08 and nothing else", () => {
    expect(ORDER.map((i) => routeHit(env, i, ORDER))).toEqual([null, null, null, null, null, null, null, "W-12", null, null, null, null]);
    expect(segHit(env, [19, 5], [21, 5])).toBe("W-12");
    expect(segHit(env, [19, 4], [21, 4])).toBe(null); // through door D-3
    const rows = geoRows(env, 7, ORDER, (i: number) => "S4-" + String(i + 1).padStart(2, "0"));
    expect(rows.find((r: any) => r.check.startsWith("Ilo's route"))).toMatchObject({ value: "Crosses W-12", bad: true });
  });

  it("expects a medium shot at S4-05 (drawn as a close-up in the scenario)", () => {
    expect(expShot(env, 4)).toBe("MS");
    expect(paneCam(env, 4).fov).toBeCloseTo((55 * Math.PI) / 180);
    expect(paneCam(env, 99)).toBe(null);
    expect(angleWord(-5.7)).toBe("eye");
    expect(angleWord(20)).toBe("low");
  });

  it("draws the plan with red walls, pins, routes and the missing clock", () => {
    const findings = airlockRun("change", "rv1").findings;
    const missing = missingItems(env, airlockRun("change").reports.inventory, findings);
    expect(missing.map((m: any) => m.id)).toEqual(["CL-1"]);
    const svg = map2d(env, { cur: 7, findings, panes: ORDER, missing, label: String });
    expect(svg.querySelectorAll(".m-wall.bad").length).toBe(1);
    expect(svg.querySelectorAll(".mpin").length).toBe(3);
    expect(svg.querySelectorAll(".m-route").length).toBe(2);
    expect(svg.querySelectorAll(".m-miss").length).toBe(1);
    expect(svg.querySelectorAll(".m-cam").length).toBe(12);
    expect(svg.querySelector(".m-cam.on")!.getAttribute("data-pane")).toBe("7");
  });
});

describe("refresh throttle", () => {
  function timers() {
    let now = 0;
    const queue: { id: number; at: number; fn: () => void }[] = [];
    let id = 0;
    return {
      t: {
        now: () => now,
        setTimeout: (fn: () => void, ms: number) => {
          queue.push({ id: ++id, at: now + ms, fn });
          return id;
        },
        clearTimeout: (handle: number) => {
          const i = queue.findIndex((q) => q.id === handle);
          if (i >= 0) queue.splice(i, 1);
        },
      },
      advance(ms: number) {
        now += ms;
        for (const q of queue.filter((q) => q.at <= now)) {
          queue.splice(queue.indexOf(q), 1);
          q.fn();
        }
      },
    };
  }
  const settle = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };

  it("calls once per burst of plugin-data frames and once more after it (300 ms)", async () => {
    const { t, advance } = timers();
    const fn = vi.fn();
    const th = createThrottle(fn, 300, t);
    th.trigger();
    th.trigger();
    th.trigger();
    advance(0);
    expect(fn).toHaveBeenCalledTimes(1);
    await settle();
    th.trigger();
    th.trigger();
    advance(100);
    expect(fn).toHaveBeenCalledTimes(1);
    advance(200);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("queues one call behind an in-flight one, and cancel drops a pending call", async () => {
    const { t, advance } = timers();
    let release: () => void = () => {};
    const fn = vi.fn(() => new Promise<void>((r) => (release = r)));
    const th = createThrottle(fn, 300, t);
    th.trigger();
    advance(0);
    th.trigger();
    th.trigger();
    advance(400);
    expect(fn).toHaveBeenCalledTimes(1);
    release();
    await settle();
    advance(400);
    expect(fn).toHaveBeenCalledTimes(2);
    const g = vi.fn();
    const th2 = createThrottle(g, 300, t);
    th2.trigger();
    th2.cancel();
    advance(1000);
    expect(g).not.toHaveBeenCalled();
  });
});

describe("images", () => {
  it("joins chunks into a data: URL, two at a time, once each", async () => {
    const calls: string[] = [];
    const ready = vi.fn();
    const imgs = createImages(async (sha: string, n: number) => {
      calls.push(`${sha}:${n}`);
      return { data: sha + n, chunks: 2, mime: "image/png", width: 4, height: 3 };
    }, ready);
    expect(imgs.get("aaaaaaaa")).toBe(null);
    expect(imgs.get("aaaaaaaa")).toBe(null);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(imgs.get("aaaaaaaa")).toMatchObject({ url: "data:image/png;base64,aaaaaaaa0aaaaaaaa1", w: 4, h: 3 });
    expect(calls).toEqual(["aaaaaaaa:0", "aaaaaaaa:1"]);
    expect(ready).toHaveBeenCalledTimes(1);
  });
});

describe("runs list", () => {
  it("offers New run when there are none", () => {
    const onNew = vi.fn();
    const el = runsList([], Date.now(), () => {}, onNew);
    expect(el.textContent).toContain("No runs yet");
    (el.querySelector("button") as HTMLElement).click();
    expect(onNew).toHaveBeenCalled();
  });

  it("renders a row per run, opens the clicked one and shows titles as text", () => {
    const opened: string[] = [];
    const el = runsList([run(), run({ id: "sbdef", title: "<img src=x onerror=alert(1)>" })], Date.now(), (id: string) => opened.push(id));
    const rows = el.querySelectorAll('[data-testid="sb-run"]');
    expect(rows.length).toBe(2);
    expect(el.querySelector("img")).toBe(null);
    (rows[1] as HTMLElement).click();
    expect(opened).toEqual(["sbdef"]);
  });
});

// ── the run screen ───────────────────────────────────────────────────────────

const noImages = { get: () => null, failed: () => false };

function view(data: any = airlockRun("change")) {
  const calls = { back: 0, session: [] as string[], cancel: [] as string[], review: [] as (string | null)[], waive: [] as any[], change: [] as any[], boxes: [] as any[] };
  const v = createRunView({
    images: noImages,
    onBack: () => calls.back++,
    onOpenSession: (id: string) => calls.session.push(id),
    onCancel: (id: string) => calls.cancel.push(id),
    onSelectReview: (id: string | null) => calls.review.push(id),
    onWaive: async (id: string, note: string) => calls.waive.push([id, note]),
    onChange: async (b: any) => calls.change.push(b),
    onSaveBoxes: async (b: any) => calls.boxes.push(b),
  });
  document.body.replaceChildren(v.el);
  v.update(data);
  return { v, calls, el: v.el as HTMLElement };
}
const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement;
const qa = (el: HTMLElement, id: string) => [...el.querySelectorAll(`[data-testid="${id}"]`)] as HTMLElement[];

describe("run screen", () => {
  it("shows the header: revisions of the shown review, its label and the phase bar", () => {
    const { v, el, calls } = view();
    expect(v.live).toBe(true);
    expect(q(el, "sb-run-title").textContent).toBe("Chapter 4 — Airlock");
    expect(q(el, "sb-pill-sb").textContent).toBe("Storyboard r13");
    expect(q(el, "sb-pill-env").textContent).toBe("Environment r8");
    expect(q(el, "sb-pill-review").textContent).toBe("Change review 1");
    expect(q(el, "sb-phases").querySelectorAll(".ph").length).toBe(8);
    expect(q(el, "sb-phases").querySelector(".ph.on")!.textContent).toBe("Re-review");
    q(el, "sb-orc-open").click();
    expect(calls.session).toEqual(["sess-orc"]);
  });

  it("lists the reviews with their changes and status, and switches review on click", () => {
    const { el, calls } = view();
    const revs = qa(el, "sb-review");
    expect(revs.map((r) => r.querySelector("b")!.textContent)).toEqual(["Round 1 · full pass", "Change review 1"]);
    expect(revs[0].textContent).toContain("11 findings");
    expect(revs[1].textContent).toContain("Running 3/11");
    expect(revs[1].textContent).toContain("S4-04 – S4-08 (5 panes)");
    expect(revs[1].textContent).toContain("S4-05 redrawn as a medium shot");
    expect(revs[1].classList.contains("on")).toBe(true);
    revs[0].click();
    revs[1].click();
    // An earlier review by id; the live one by null (follow it again).
    expect(calls.review).toEqual(["rv1", null]);
  });

  it("redraws the whole screen for an earlier review", () => {
    const { v, el } = view();
    v.update(airlockRun("change", "rv1"));
    expect(q(el, "sb-pill-review").textContent).toBe("Round 1 · full pass");
    expect(qa(el, "sb-finding").length).toBe(11);
    expect(qa(el, "sb-review")[0].classList.contains("on")).toBe(true);
    expect(qa(el, "sb-thumb").some((t) => t.classList.contains("oos"))).toBe(false);
  });

  it("lists the sessions with live status, activity, per-pane progress and ↗", () => {
    const { el, calls } = view();
    const rows = qa(el, "sb-session");
    expect(rows.length).toBe(13); // orchestrator, environment builder, 11 reviewers
    const anatomy = rows.find((r) => r.dataset.role === "anatomy")!;
    expect(anatomy.textContent).toContain("S4-05");
    expect(anatomy.querySelector(".av.live")).toBeTruthy();
    expect(anatomy.querySelectorAll(".dots i").length).toBe(12);
    expect(anatomy.querySelectorAll(".dots i.na").length).toBe(7);
    (anatomy.querySelector('[data-testid="sb-open-session"]') as HTMLElement).click();
    expect(calls.session).toEqual(["sess-anatomy"]);
  });

  it("dims the filmstrip outside the review's scope and badges panes with findings", () => {
    const { el } = view();
    const thumbs = qa(el, "sb-thumb");
    expect(thumbs.length).toBe(12);
    expect(thumbs.filter((t) => t.classList.contains("oos")).map((t) => t.dataset.pane)).toEqual(["0", "1", "2", "8", "9", "10", "11"]);
    expect(thumbs.filter((t) => t.classList.contains("bad")).map((t) => t.dataset.pane)).toEqual(["3", "4", "6"]);
    expect(thumbs.filter((t) => t.classList.contains("scan")).length).toBeGreaterThan(0);
  });

  it("shows the pane with its finding boxes, the camera inset and the caption", () => {
    const { el } = view();
    expect(q(el, "sb-view-title").textContent).toBe("Pane S4-05"); // follows the live sessions
    expect(q(el, "sb-stage").querySelectorAll(".vbox").length).toBe(1);
    expect(q(el, "sb-inset").textContent).toContain("Camera S4-05");
    expect(q(el, "sb-cap").textContent).toContain("Change review 1 · S4-04 – S4-08 (5 panes)");
    expect(q(el, "sb-cap").textContent).toContain("inspecting S4-05");
  });

  it("feeds the findings newest first with new / still-open tags, and severity stats", () => {
    const { el } = view();
    const feed = qa(el, "sb-finding");
    expect(feed.length).toBe(4);
    expect(feed[0].textContent).toContain("new");
    expect(feed[1].textContent).toContain("still open");
    expect(q(el, "sb-stats").textContent).toContain("1Blockers");
    expect(q(el, "sb-stats").textContent).toContain("2Minor");
  });

  it("switches tabs: page with pane boxes, 2D plan with the room filter and inventory, 3D", () => {
    const { el } = view();
    q(el, "sb-tab-page").click();
    expect(q(el, "sb-page").querySelectorAll(".pbox").length).toBe(6);
    expect(q(el, "sb-view-title").textContent).toBe("Page 1");
    q(el, "sb-tab-2d").click();
    expect(q(el, "sb-map2d").querySelector("svg.plan")).toBeTruthy();
    expect(qa(el, "sb-room").map((b) => b.textContent)).toEqual(["All rooms", "Airlock A", "Corridor C", "Ops Room", "Storage"]);
    expect(q(el, "sb-inventory").textContent).toContain("Wall clock · missing");
    qa(el, "sb-room")[3].click();
    expect(q(el, "sb-view-title").textContent).toBe("2D map · Ops Room");
    q(el, "sb-tab-3d").click();
    expect(q(el, "sb-3d")).toBeTruthy();
    expect(q(el, "sb-3d-cam")).toBeTruthy();
    q(el, "sb-mini").click();
    expect(q(el, "sb-view-title").textContent).toContain("2D map");
  });

  it("says plainly when there is no environment model yet", () => {
    const { el } = view(airlockRun("noenv"));
    q(el, "sb-tab-2d").click();
    expect(q(el, "sb-empty").textContent).toContain("No environment model yet");
    q(el, "sb-tab-3d").click();
    expect(q(el, "sb-empty").textContent).toContain("No environment model yet");
    expect(q(el, "sb-mini").textContent).toContain("No environment model yet");
  });

  it("shows an intake run with no panes and no reviews", () => {
    const { el } = view(airlockRun("empty"));
    expect(q(el, "sb-empty").textContent).toContain("No panes yet");
    expect(q(el, "sb-reviews").textContent).toContain("Spawning");
    expect(el.textContent).not.toContain("undefined");
  });

  it("renders agent text as text, never as markup", () => {
    const d = airlockRun("change");
    d.findings[0].message = '<img src=x onerror="alert(1)">';
    d.reports.dialogue.lines[0].text = "<script>alert(1)</script>";
    const { el } = view(d);
    expect(el.querySelector("img[onerror]")).toBe(null);
    expect(q(el, "sb-feed").textContent).toContain('<img src=x onerror="alert(1)">');
    (qa(el, "sb-session").find((r) => r.dataset.role === "dialogue") as HTMLElement).click();
    expect(el.querySelector("script")).toBe(null);
    expect(q(el, "sb-lens").textContent).toContain("<script>alert(1)</script>");
  });

  it("pulses only the findings that arrived since the last answer", () => {
    const d = airlockRun("change");
    const { v, el } = view({ ...d, findings: d.findings.slice(0, 3) });
    expect(el.querySelectorAll(".f.new").length).toBe(0);
    v.update(d);
    expect(el.querySelectorAll(".f.new").length).toBe(1);
  });

  it("asks twice before cancelling the run", () => {
    const { el, calls } = view();
    q(el, "sb-cancel").click();
    expect(calls.cancel).toEqual([]);
    expect(q(el, "sb-cancel").textContent).toContain("Confirm cancel");
    q(el, "sb-cancel").click();
    expect(calls.cancel).toEqual(["sb18"]);
  });
});

describe("reviewer views", () => {
  const expected: Record<string, string[]> = {
    orchestrator: ["What changed", "Reviewer sessions", "Findings ledger", "SB-F012", "Change reviews", "Activity"],
    dialogue: ["Script → panes", "Seal's holding.", "No pane", "Matched"],
    anatomy: ["pose overlay", "Close-ups", "Right hand", "All panes"],
    character: ["Reference · Mara", "Red patch, left shoulder", "Ilo in every pane", "State timeline", "missing"],
    environment: ["Before", "Now · S4-07", "Hatch drawn closed", "Set states", "Hatch D-2"],
    shot_grammar: ["Shot sizes", "Every cut on the plan", "S4-01 → S4-02", "Crosses line"],
    coverage: ["Beats → panes", "Pressure drops", "Format checklist", "Transition marks"],
    cold_read: ["Summary vs manuscript", "Someone opens a hatch — unclear who", "Unclear", "Partial"],
    timing_sound: ["Animatic timeline", "total 32.8 s", "Shots that are too short"],
    geospatial: ["Plan at", "Checks for", "Sightline Mara ↔ Ilo", "All panes", "W-12"],
    framing: ["Drawn · S4-08", "Camera S4-08 in 3D", "Framing checks", "Shot size", "Camera angle"],
    inventory: ["Items in model", "Ops Room", "CL-1", "Missing", "Wrong size"],
    environment_builder: ["Rooms", "Cameras"],
  };

  // The artist's view belongs to write runs: pageWriter.test.ts covers it.
  // The design's scenario (airlock.mjs) has the eleven reviewers of before 1.16.0: no scale session.
  for (const role of (LENS_ROLES as string[]).filter((r) => r !== "artist" && r !== "scale" && r !== "emotion" && r !== "objects")) {
    it(`${role}: opens from its session, draws its view and returns with ← Overview`, () => {
      const { el, calls } = view();
      const row = qa(el, "sb-session").find((r) => r.dataset.role === role)!;
      expect(row).toBeTruthy();
      row.click();
      const lens = q(el, "sb-lens");
      expect(lens.dataset.role).toBe(role);
      for (const text of expected[role]) expect(lens.textContent).toContain(text);
      expect(lens.textContent).not.toMatch(/undefined|NaN|\[object/);
      q(el, "sb-lens-open").click();
      expect(calls.session.length).toBe(1);
      q(el, "sb-lens-back").click();
      expect(q(el, "sb-lens")).toBe(null);
      expect(q(el, "sb-view-title").textContent).toMatch(/^Pane /);
    });
  }

  it("keeps its scroll position across live refreshes", () => {
    const d = airlockRun("change");
    const { v, el } = view(d);
    qa(el, "sb-session").find((r) => r.dataset.role === "orchestrator")!.click();
    const lens = q(el, "sb-lens");
    lens.scrollTop = 240;
    const next = airlockRun("change");
    next.activity = [{ at: "2026-12-12T10:06:00.000Z", text: "Another line", status: "info" }, ...next.activity];
    v.update(next);
    const again = q(el, "sb-lens");
    expect(again).not.toBe(lens); // redrawn…
    expect(again.textContent).toContain("Another line");
    expect(again.scrollTop).toBe(240); // …where it was
  });

  it("waives a MINOR ledger entry after a second click, and offers nothing for a MAJOR", async () => {
    const { el, calls } = view();
    qa(el, "sb-session").find((r) => r.dataset.role === "orchestrator")!.click();
    const waives = qa(el, "sb-waive");
    expect(waives.map((b) => b.dataset.ledger)).toEqual(["SB-F006", "SB-F011", "SB-F012"]);
    waives[0].click();
    (q(el, "sb-lens").querySelector('input[aria-label="Waiver note"]') as HTMLInputElement).value = "stylised";
    q(el, "sb-waive-confirm").click();
    await Promise.resolve();
    expect(calls.waive).toEqual([["SB-F006", "stylised"]]);
  });

  it("shows the findings box only for the selected reviewer and dims the others", () => {
    const d = airlockRun("change", "rv1");
    const { el } = view(d);
    qa(el, "sb-thumb").find((t) => t.dataset.pane === "6")!.click();
    expect(q(el, "sb-stage").querySelectorAll(".vbox").length).toBe(1);
    expect(q(el, "sb-feed").querySelectorAll(".f").length).toBe(11);
    qa(el, "sb-session").find((r) => r.dataset.role === "anatomy")!.click();
    expect(q(el, "sb-feed").querySelectorAll(".f").length).toBe(1);
  });
});

describe("card 3's answer", () => {
  /// `GET run` as card 3 answers it: `set_states` rather than `setStates`,
  /// and the engine's facts in `geo`.
  function engineRun() {
    const d = airlockRun("change");
    const { setStates, ...rest } = d.env;
    d.env = { ...rest, set_states: setStates, env_rev: 8, committed: true, counts: {} };
    d.geo = {
      env_rev: 8,
      problems: 1,
      missing: [],
      expected_shot: { 4: "WS" },
      by_pane: {
        4: [{ id: "camera_room:4", check: "camera_room", role: "geospatial", pane: 4, ok: true, message: "Camera 5 stands in Corridor C", characters: [] }],
        7: [{ id: "route_wall:7:ilo:W-12", check: "route_wall", role: "geospatial", pane: 7, ok: false, message: "Ilo walks through W-12", wall_id: "W-12", characters: ["ilo"] }],
      },
    };
    return d;
  }

  it("reads set_states and shows the engine's facts and expected shots", () => {
    const { el } = view(engineRun());
    qa(el, "sb-session").find((r) => r.dataset.role === "environment")!.click();
    expect(q(el, "sb-lens").textContent).toContain("Hatch D-2");
    qa(el, "sb-session").find((r) => r.dataset.role === "geospatial")!.click();
    const geo = q(el, "sb-lens").textContent!;
    expect(geo).toContain("computed by the geometry engine");
    expect(geo).toContain("Camera position");
    expect(geo).toContain("Camera 5 stands in Corridor C");
    expect(geo).not.toContain("Sightline Mara"); // the page's own rows are not mixed in
    qa(el, "sb-session").find((r) => r.dataset.role === "framing")!.click();
    // S4-05 is drawn CU; the engine's expected shot (WS here) wins over the
    // page's own projection (MS).
    expect(q(el, "sb-lens").textContent).toContain("CU/WS");
  });
});
describe("forms", () => {
  it("combo: searches, picks one, or several", () => {
    const changes: any[] = [];
    const c = combo({ options: [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta", hint: "second" }], onChange: (v: any) => changes.push(v) });
    document.body.replaceChildren(c.el);
    (c.el.querySelector(".cb-btn") as HTMLElement).click();
    const search = c.el.querySelector(".cb-search") as HTMLInputElement;
    search.value = "sec";
    search.dispatchEvent(new Event("input"));
    const opts = c.el.querySelectorAll(".cb-opt");
    expect(opts.length).toBe(1);
    (opts[0] as HTMLElement).click();
    expect(c.get()).toBe("b");
    expect(changes).toEqual(["b"]);
    const m = combo({ multiple: true, options: [{ value: "1", label: "S4-02" }, { value: "2", label: "S4-03" }] });
    document.body.replaceChildren(m.el);
    (m.el.querySelector(".cb-btn") as HTMLElement).click();
    (m.el.querySelectorAll(".cb-opt")[0] as HTMLElement).click();
    (m.el.querySelectorAll(".cb-opt")[1] as HTMLElement).click();
    expect(m.get()).toEqual(["1", "2"]);
  });

  it("New run: every Peckboard field is a dropdown, no Fable model, and the body is complete", async () => {
    const state = {
      folders: [{ id: "f1", name: "chapter4", path: "/w/ch4" }],
      models: [{ id: "claude:claude-opus-5-5", name: "Opus 5.5" }, { id: "claude:claude-fable-5-2", name: "Fable 5.2" }],
      roles: ROLES,
      defaults: { model: "claude:claude-opus-5-5", batchWindowSec: 60, roundCap: 3 },
      scope_folder: "f1",
    };
    const files = { available: true, live: true, files: [{ path: "ms/ch4.md", size: 9, kind: "text" }, { path: "refs/a.png", size: 9, kind: "image" }], dirs: [{ path: "boards/ch4", images: 12 }] };
    const submitted: any[] = [];
    const form = newRunForm({ state, loadFiles: async () => files, onSubmit: async (b: any) => submitted.push(b), onCancel: () => {} });
    document.body.replaceChildren(form);
    await new Promise((r) => setTimeout(r, 0));
    // No dropdown sits inside a <label>: a click in a label re-clicks its
    // button, which reopened the list right after a pick (seen in a browser).
    expect(form.querySelector("label .cb")).toBe(null);
    // Only the title (and the two numbers) take typing.
    expect([...form.querySelectorAll('input[type="text"]')].length).toBe(1);
    expect(form.textContent).not.toMatch(/fable/i);
    (form.querySelector('[data-testid="sb-new-model"]') as HTMLElement).click();
    expect(form.textContent).not.toMatch(/fable/i);
    const pick = (testid: string, value: string) => {
      const btn = form.querySelector(`[data-testid="${testid}"]`) as HTMLElement;
      btn.click();
      (btn.parentElement!.querySelector(`.cb-opt[data-value="${value}"]`) as HTMLElement).click();
    };
    (form.querySelector('[data-testid="sb-new-title"]') as HTMLInputElement).value = "Chapter 4";
    pick("sb-new-manuscript", "ms/ch4.md");
    pick("sb-new-source", "boards/ch4");
    form.dispatchEvent(new Event("submit"));
    await Promise.resolve();
    expect(submitted.length).toBe(1);
    expect(submitted[0]).toMatchObject({ folder_id: "f1", title: "Chapter 4", manuscript: "ms/ch4.md", storyboard_source: "boards/ch4", model: "claude:claude-opus-5-5", references: [] });
    expect(submitted[0].settings.roles.length).toBe(11);
    expect(Object.keys(submitted[0].settings.models).length).toBe(11);
  });

  it("New run: says how to get a file list when the folder has none", async () => {
    const form = newRunForm({ state: { folders: [{ id: "f1", name: "a", path: "/a" }], models: [], roles: ROLES, defaults: {} }, loadFiles: async () => ({ available: false, hint: "Open Storyboards from Folders → a" }), onSubmit: async () => {}, onCancel: () => {} });
    document.body.replaceChildren(form);
    await new Promise((r) => setTimeout(r, 0));
    expect(form.querySelector('[data-testid="sb-files-note"]')!.textContent).toContain("Open Storyboards from Folders → a");
    expect((form.querySelector('[data-testid="sb-new-manuscript"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it("Record change: refuses a change that names nothing, then submits panes, items and set states", async () => {
    const d = airlockRun("change");
    const sent: any[] = [];
    const dlg = changeDialog({ panes: d.panes, env: normEnv(d.env), onSubmit: async (b: any) => sent.push(b), onClose: () => {} });
    document.body.replaceChildren(dlg);
    const form = dlg.querySelector("form") as HTMLFormElement;
    (form.querySelector('[data-testid="sb-chg-summary"]') as HTMLTextAreaElement).value = "Redrew S4-05";
    form.dispatchEvent(new Event("submit"));
    await Promise.resolve();
    expect(sent).toEqual([]);
    expect(form.textContent).toContain("Name at least one pane");
    const btn = form.querySelector('[data-testid="sb-chg-panes"]') as HTMLElement;
    btn.click();
    (btn.parentElement!.querySelector('.cb-opt[data-value="4"]') as HTMLElement).click();
    const st = form.querySelector('[data-testid="sb-chg-states"]') as HTMLElement;
    st.click();
    (st.parentElement!.querySelector('.cb-opt[data-value="valve-hv03"]') as HTMLElement).click();
    form.dispatchEvent(new Event("submit"));
    await Promise.resolve();
    expect(sent).toEqual([{ summary: "Redrew S4-05", panes: [4], items: [], set_states: ["valve-hv03"], env_touched: false }]);
  });
});
