// @vitest-environment happy-dom
//
// Page tests (card 1): the pure helpers, the refresh throttle, and the two
// screens the page shell renders — the runs list and the run view.

import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain JS page module
import { createRunView, runsList } from "../page/view.js";
import {
  clock,
  createThrottle,
  dataUrl,
  isLive,
  phaseSteps,
  relTime,
  runCount,
  runLine,
  runStatusLabel,
  runTone,
  toMs,
  // @ts-expect-error plain JS page module
} from "../page/util.js";

const PHASES = [
  { id: "intake", label: "Intake" },
  { id: "environment", label: "Environment" },
  { id: "freeze", label: "Freeze" },
  { id: "review", label: "Review" },
];

function run(extra: Record<string, unknown> = {}): any {
  return {
    id: "sbabc",
    title: "Chapter 4 — Airlock",
    manuscript: "manuscript/ch4.md",
    storyboard_source: "boards/ch4",
    status: "reviewing",
    phase: "review",
    sb_rev: 12,
    env_rev: 7,
    pane_count: 12,
    open_findings: 2,
    review_ids: [],
    session_id: "s1",
    model: "claude:claude-opus-5",
    settings: { batchWindowSec: 60, roundCap: 3, roles: ["dialogue", "anatomy"], models: { dialogue: "claude:claude-sonnet-5-5" } },
    now: "Waiting for reviewer reports",
    error: null,
    created_at: "2026-12-12T10:00:00.000Z",
    live: true,
    ...extra,
  };
}

const ROLES = [
  { id: "orchestrator", name: "Orchestrator", initials: "OR", colour: "#8b9cff", text_only: false, reviewer: false },
  { id: "dialogue", name: "Dialogue", initials: "DL", colour: "#5ec8ff", text_only: true, reviewer: true },
  { id: "anatomy", name: "Anatomy", initials: "AN", colour: "#ff8fb1", text_only: false, reviewer: true },
];

describe("helpers", () => {
  it("knows which runs are live", () => {
    expect(isLive(run({ status: "intake" }))).toBe(true);
    expect(isLive(run({ status: "reviewing" }))).toBe(true);
    for (const status of ["needs-owner", "closed", "cancelled", "failed"]) {
      expect(isLive(run({ status }))).toBe(false);
    }
    expect(isLive(null)).toBe(false);
  });

  it("labels and tones every run status", () => {
    expect(runStatusLabel(run({ status: "needs-owner" }))).toBe("Needs you");
    expect(runTone(run({ status: "closed" }))).toBe("ok");
    expect(runTone(run({ status: "failed" }))).toBe("bad");
    expect(runTone(run({ status: "needs-owner" }))).toBe("bad");
    expect(runTone(run({ status: "reviewing" }))).toBe("live");
    expect(runTone(run({ status: "cancelled" }))).toBe("");
  });

  it("summarises a run in one line", () => {
    expect(runLine(run())).toBe("12 panes · storyboard r12 · environment r7 · 2 open");
    expect(runLine(run({ pane_count: 0, open_findings: 0 }))).toBe("no panes yet · storyboard r12 · environment r7");
  });

  it("counts runs in English", () => {
    expect(runCount(0)).toBe("none yet");
    expect(runCount(1)).toBe("1 run");
    expect(runCount(7)).toBe("7 runs");
  });

  it("marks the phase bar up to the current phase", () => {
    const steps = phaseSteps(run({ phase: "freeze" }), PHASES);
    expect(steps.map((s: any) => [s.id, s.done, s.on, s.width])).toEqual([
      ["intake", true, false, 100],
      ["environment", true, false, 100],
      ["freeze", false, true, 45],
      ["review", false, false, 0],
    ]);
    // An unknown phase marks nothing rather than everything.
    expect(phaseSteps(run({ phase: "nope" }), PHASES).every((s: any) => !s.done && !s.on)).toBe(true);
    expect(phaseSteps(run(), [])).toEqual([]);
  });

  it("formats times", () => {
    const now = Date.parse("2026-12-12T12:00:00.000Z");
    expect(relTime(now - 10_000, now)).toBe("just now");
    expect(relTime(now - 240_000, now)).toBe("4 min ago");
    expect(relTime(now - 3 * 3600_000, now)).toBe("3 h ago");
    expect(relTime(now - 48 * 3600_000, now)).toBe("2 d ago");
    expect(relTime(0, now)).toBe("");
    expect(toMs("nonsense")).toBe(0);
    expect(clock("nonsense")).toBe("");
    expect(clock("2026-12-12T12:00:00.000Z")).toMatch(/^\d\d:\d\d:\d\d$/);
  });

  it("rebuilds a data: URL from image chunks", () => {
    expect(dataUrl("image/jpeg", ["aa", "bb"])).toBe("data:image/jpeg;base64,aabb");
    expect(dataUrl(null, [])).toBe("data:image/png;base64,");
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

  /// Let the throttle's promise chain settle (it awaits `fn` through two
  /// microtask turns before it clears `inflight`).
  const settle = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };

  it("calls once per burst and once more after it", async () => {
    const { t, advance } = timers();
    const fn = vi.fn();
    const th = createThrottle(fn, 300, t);
    th.trigger();
    th.trigger();
    th.trigger();
    expect(fn).toHaveBeenCalledTimes(0);
    advance(0);
    expect(fn).toHaveBeenCalledTimes(1);
    await settle();
    th.trigger();
    advance(100);
    expect(fn).toHaveBeenCalledTimes(1); // still inside the window
    advance(200);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("queues one call behind an in-flight one", async () => {
    const { t, advance } = timers();
    let release: () => void = () => {};
    const fn = vi.fn(() => new Promise<void>((r) => (release = r)));
    const th = createThrottle(fn, 300, t);
    th.trigger();
    advance(0);
    expect(fn).toHaveBeenCalledTimes(1);
    th.trigger();
    th.trigger();
    advance(400);
    expect(fn).toHaveBeenCalledTimes(1);
    release();
    await settle();
    advance(400);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("cancel drops a pending call", () => {
    const { t, advance } = timers();
    const fn = vi.fn();
    const th = createThrottle(fn, 300, t);
    th.trigger();
    th.cancel();
    advance(1000);
    expect(fn).toHaveBeenCalledTimes(0);
  });

  it("a throwing fn does not wedge the throttle", async () => {
    const { t, advance } = timers();
    const fn = vi.fn(() => {
      throw new Error("boom");
    });
    const th = createThrottle(fn, 300, t);
    th.trigger();
    advance(0);
    expect(fn).toHaveBeenCalledTimes(1);
    await settle();
    th.trigger();
    advance(300);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe("runs list", () => {
  it("tells the owner how to start one when there are none", () => {
    const el = runsList([], Date.now(), () => {});
    expect(el.textContent).toContain("No runs yet");
    expect(el.textContent).toContain("sbr_start");
  });

  it("renders a row per run and opens the clicked one", () => {
    const opened: string[] = [];
    const el = runsList([run(), run({ id: "sbdef", title: "Chapter 5" })], Date.parse("2026-12-12T12:00:00.000Z"), (id: string) =>
      opened.push(id),
    );
    const rows = el.querySelectorAll('[data-testid="sb-run"]');
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain("Chapter 4 — Airlock");
    expect(rows[0].textContent).toContain("Reviewing");
    expect(rows[0].textContent).toContain("2 h ago");
    (rows[1] as HTMLElement).click();
    expect(opened).toEqual(["sbdef"]);
  });

  it("renders a title as text, never as markup", () => {
    const el = runsList([run({ title: "<img src=x onerror=alert(1)>" })], Date.now(), () => {});
    expect(el.querySelector("img")).toBe(null);
    expect(el.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("keeps the plain attributes a row needs (data-run, type)", () => {
    // h() must fall through to setAttribute for anything it has no special
    // case for: the list restores keyboard focus through [data-run].
    const el = runsList([run()], Date.now(), () => {});
    const row = el.querySelector('[data-testid="sb-run"]') as HTMLElement;
    expect(row.getAttribute("data-run")).toBe("sbabc");
    expect(row.getAttribute("type")).toBe("button");
  });
});

describe("run view", () => {
  function view(data: Record<string, unknown>) {
    const calls: { back: number; session: string[]; cancel: string[] } = { back: 0, session: [], cancel: [] };
    const v = createRunView({
      onBack: () => calls.back++,
      onOpenSession: (id: string) => calls.session.push(id),
      onCancel: (id: string) => calls.cancel.push(id),
    });
    v.update({ roles: ROLES, phases: PHASES, activity: [], ...data });
    return { v, calls, el: v.el as HTMLElement };
  }

  const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement;

  it("shows the revisions, the status, the phase bar and the live line", () => {
    const { v, el } = view({ run: run() });
    expect(v.live).toBe(true);
    expect(q(el, "sb-run-title").textContent).toBe("Chapter 4 — Airlock");
    expect(q(el, "sb-pill-sb").textContent).toBe("Storyboard r12");
    expect(q(el, "sb-pill-env").textContent).toBe("Environment r7");
    expect(q(el, "sb-pill-status").textContent).toBe("Reviewing");
    expect(q(el, "sb-phases").querySelectorAll(".ph").length).toBe(4);
    expect(q(el, "sb-phases").querySelectorAll(".ph.done").length).toBe(3);
    // The phase bar's fill: the current phase is part-way, the ones before it full.
    expect((q(el, "sb-phases").querySelector(".ph.on i b") as HTMLElement).style.width).toBe("45%");
    expect((q(el, "sb-phases").querySelector(".ph.done i b") as HTMLElement).style.width).toBe("100%");
    expect(q(el, "sb-reviews").textContent).toContain("No reviews yet.");
    expect(q(el, "sb-reviews").textContent).toContain("Waiting for reviewer reports");
  });

  it("lists the orchestrator session and the enabled reviewers with their models", () => {
    const { calls, el } = view({ run: run() });
    const session = q(el, "sb-session");
    expect(session.textContent).toContain("Orchestrator");
    expect(session.textContent).toContain("claude:claude-opus-5");
    q(el, "sb-open-session").click();
    expect(calls.session).toEqual(["s1"]);

    const roles = el.querySelectorAll('[data-testid="sb-role"]');
    expect(roles.length).toBe(2);
    expect(roles[0].textContent).toContain("Dialogue");
    expect(roles[0].textContent).toContain("claude:claude-sonnet-5-5");
    // A role with no model of its own falls back to the run's.
    expect(roles[1].textContent).toContain("claude:claude-opus-5");
  });

  it("shows the empty storyboard stage and the activity feed", () => {
    const { el } = view({
      run: run({ pane_count: 0 }),
      activity: [
        { at: "2026-12-12T10:00:01.000Z", text: "Orchestrator session started", status: "info" },
        { at: "2026-12-12T10:00:00.000Z", text: "Run started", status: "info" },
      ],
    });
    expect(q(el, "sb-stage").textContent).toContain("No panes registered yet.");
    expect(q(el, "sb-stage").textContent).toContain("boards/ch4");
    expect(q(el, "sb-stage").textContent).toContain("Manuscript: manuscript/ch4.md");
    expect(el.querySelectorAll('[data-testid="sb-act"]').length).toBe(2);
    expect(q(el, "sb-activity").textContent).toContain("Orchestrator session started");
  });

  it("offers Cancel on a live run only, and Back always", () => {
    const { v, calls, el } = view({ run: run() });
    expect((q(el, "sb-cancel") as HTMLButtonElement).disabled).toBe(false);
    q(el, "sb-cancel").click();
    expect(calls.cancel).toEqual(["sbabc"]);
    q(el, "sb-back").click();
    expect(calls.back).toBe(1);

    v.update({ run: run({ status: "closed", live: false }), roles: ROLES, phases: PHASES, activity: [] });
    expect(v.live).toBe(false);
    expect((q(el, "sb-cancel") as HTMLButtonElement).disabled).toBe(true);
    expect(q(el, "sb-pill-status").textContent).toBe("Closed");
  });

  it("never prints a \"null\" placeholder for an absent optional", () => {
    // `replaceChildren(null)` would render the text "null"; setChildren skips it.
    const { el } = view({ run: run({ error: null }) });
    expect(el.textContent).not.toContain("null");
  });

  it("shows a failed run's error", () => {
    const { el } = view({ run: run({ status: "failed", error: "no provider", live: false }) });
    expect(q(el, "sb-reviews").textContent).toContain("no provider");
    expect(q(el, "sb-pill-status").textContent).toBe("Failed");
  });

  it("survives an answer with no run", () => {
    const { el, v } = view({ run: run() });
    v.update({});
    expect(q(el, "sb-run-title").textContent).toBe("Chapter 4 — Airlock");
  });
});
