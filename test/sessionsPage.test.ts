// @vitest-environment happy-dom
//
// The Sessions tab (page/sessions.js) against the fixture moments
// `sessions-live` and `sessions-blocked`: tiles, filter chips, the wide tile,
// the banner's Resume slot, the run screen's tab, and the 2 s poll that runs
// only while the tab is shown and the document visible.

import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain JS page module
import { createSessionsView, countChips, filterTiles, groupOf, SESSIONS_POLL_MS } from "../page/sessions.js";
// @ts-expect-error plain JS page module
import { createRunView } from "../page/run.js";
// @ts-expect-error fixture module
import { airlockRun, airlockSessions } from "./fixtures/airlock.mjs";

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  document.dispatchEvent(new Event("visibilitychange"));
}

function mount(at = "sessions-live") {
  const calls: (string | null)[] = [];
  const opened: string[] = [];
  const rooms: string[] = [];
  const sv = createSessionsView({
    load: (full: string | null) => {
      calls.push(full);
      return Promise.resolve(airlockSessions(at, full));
    },
    onOpenSession: (sid: string) => opened.push(sid),
    onOpenRoom: (ch: string) => rooms.push(ch),
  });
  document.body.replaceChildren(sv.el);
  return { sv, calls, opened, rooms };
}

const tiles = (root: ParentNode = document) => [...root.querySelectorAll('[data-testid="sb-sv-grid"] [data-testid="sb-sv-tile"]')] as HTMLElement[];
const flush = async () => {
  for (let k = 0; k < 5; k++) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
  setHidden(false);
});

describe("helpers", () => {
  it("groups, counts and filters tiles for the chips", () => {
    const d = airlockSessions("sessions-blocked");
    expect(groupOf("working")).toBe("working");
    expect(groupOf("awaiting_approval")).toBe("waiting");
    expect(groupOf("usage_limit")).toBe("stopped");
    expect(countChips(d.tiles)).toEqual(d.counts);
    expect(filterTiles(d.tiles, "waiting").every((t: any) => groupOf(t.status) === "waiting")).toBe(true);
    expect(filterTiles(d.tiles, "all").length).toBe(d.tiles.length);
  });
});

describe("the Sessions view", () => {
  it("renders a tile per session with header, progress, feed and links, blocked first", () => {
    const { sv, opened, rooms } = mount("sessions-blocked");
    sv.update(airlockSessions("sessions-blocked"));
    const list = tiles();
    expect(list.length).toBe(15);
    // Blocked first (in role order: anatomy, character, coverage, framing).
    expect(list.slice(0, 4).map((t) => t.dataset.status)).toEqual(["failed", "awaiting_approval", "gone", "usage_limit"]);
    expect(list.slice(0, 4).every((t) => t.classList.contains("blocked"))).toBe(true);
    const framing = list.find((t) => t.dataset.role === "framing")!;
    expect(framing.querySelector(".who b")!.textContent).toBe("Framing · 3D");
    expect(framing.querySelector(".who small")!.textContent).toBe("claude-sonnet-5-5 · Change review 1");
    expect(framing.querySelector('[data-testid="sb-sv-status"]')!.textContent).toBe("Usage limit");
    expect(framing.querySelector(".svt-pl span")!.textContent).toMatch(/^Pane \d\/5/);
    expect(framing.querySelectorAll('[data-testid="sb-sv-feed"] li').length).toBe(8);
    expect(framing.querySelector('[data-testid="sb-sv-feed"] li:last-child span')!.textContent).toMatch(/usage limit/);

    // The banner says why, and leaves the Resume slot.
    const banner = document.querySelector('[data-testid="sb-sv-banner"]') as HTMLElement;
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain("Paused · usage limit");
    const slot = banner.querySelector('span[data-slot="resume"]')!;
    expect(slot).not.toBe(null);
    // What the resume code puts in the slot survives a refresh.
    slot.append(document.createElement("button"));
    sv.update(airlockSessions("sessions-blocked"));
    expect(document.querySelector('span[data-slot="resume"] button')).not.toBe(null);

    // Links: open the session, open the room channel.
    const dialogue = tiles().find((t) => t.dataset.role === "dialogue")!;
    (dialogue.querySelector('[data-testid="sb-sv-open"]') as HTMLElement).click();
    (dialogue.querySelector('[data-testid="sb-sv-room"]') as HTMLElement).click();
    expect(opened).toEqual(["sess-dialogue-2"]);
    expect(rooms).toEqual(["SB-F005"]);
    expect(dialogue.querySelector('[data-testid="sb-sv-room"]')!.textContent).toBe("Room #SB-F005");
    // Neither link expanded the tile.
    expect(tiles().some((t) => t.classList.contains("wide"))).toBe(false);
  });

  it("filters with the chips and shows their counts", () => {
    const { sv } = mount("sessions-blocked");
    const d = airlockSessions("sessions-blocked");
    sv.update(d);
    const chip = (id: string) => document.querySelector(`[data-testid="sb-sv-chip-${id}"]`) as HTMLElement;
    expect(chip("all").querySelector(".n")!.textContent).toBe(String(d.counts.all));
    expect(chip("waiting").querySelector(".n")!.textContent).toBe(String(d.counts.waiting));
    expect(chip("all").getAttribute("aria-pressed")).toBe("true");
    chip("waiting").click();
    expect(chip("waiting").getAttribute("aria-pressed")).toBe("true");
    expect(tiles().map((t) => t.dataset.status).sort()).toEqual(["awaiting_approval", "waiting_originator"]);
    chip("stopped").click();
    expect(tiles().every((t) => ["usage_limit", "failed", "gone", "idle_done"].includes(t.dataset.status!))).toBe(true);
    expect(tiles().length).toBe(d.counts.stopped);
    chip("working").click();
    expect(tiles().length).toBe(0);
    expect(document.querySelector('[data-testid="sb-sv-empty"]')!.textContent).toBe("No working sessions right now.");
    chip("all").click();
    expect(tiles().length).toBe(d.counts.all);
  });

  it("makes a clicked tile wide with its full log, and back", async () => {
    vi.useFakeTimers();
    const { sv, calls } = mount("sessions-live");
    sv.start();
    await flush();
    expect(calls).toEqual([null]);
    const orc = tiles().find((t) => t.dataset.role === "orchestrator")!;
    expect(orc.getAttribute("aria-expanded")).toBe("false");
    orc.click();
    await flush();
    expect(calls).toEqual([null, "sess-orc"]);
    const wide = tiles().find((t) => t.dataset.role === "orchestrator")!;
    expect(wide.classList.contains("wide")).toBe(true);
    expect(wide.getAttribute("aria-expanded")).toBe("true");
    expect(wide.querySelectorAll('[data-testid="sb-sv-feed"] li').length).toBe(50);
    expect(wide.querySelector('[data-testid="sb-sv-full"]')!.textContent).toBe("Collapse");
    // The full log stays asked for on every poll while the tile is wide.
    await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS);
    expect(calls[calls.length - 1]).toBe("sess-orc");
    (wide.querySelector('[data-testid="sb-sv-full"]') as HTMLElement).click();
    await flush();
    expect(calls[calls.length - 1]).toBe(null);
    expect(tiles().some((t) => t.classList.contains("wide"))).toBe(false);
    // Keyboard: Enter on a focused tile expands it too.
    const first = tiles()[0];
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(tiles()[0].classList.contains("wide") || tiles().some((t) => t.classList.contains("wide"))).toBe(true);
    sv.stop();
  });

  it("collapses the earlier reviews' sessions", () => {
    const { sv } = mount("sessions-live");
    sv.update(airlockSessions("sessions-live"));
    const btn = document.querySelector('[data-testid="sb-sv-earlier"]') as HTMLElement;
    expect(btn.textContent).toBe("Earlier reviews · 4 sessions");
    const grid = document.querySelector('[data-testid="sb-sv-earlier-grid"]') as HTMLElement;
    expect(grid.hidden).toBe(true);
    btn.click();
    expect(grid.hidden).toBe(false);
    expect(grid.querySelectorAll('[data-testid="sb-sv-tile"]').length).toBe(4);
  });

  it("polls every 2 s while shown, pauses while the document is hidden, and stops", async () => {
    vi.useFakeTimers();
    const { sv, calls } = mount("sessions-live");
    expect(calls.length).toBe(0); // nothing until the tab is shown
    sv.start();
    await flush();
    expect(calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS);
    expect(calls.length).toBe(2);
    await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS);
    expect(calls.length).toBe(3);
    expect(document.querySelector('[data-testid="sb-sv-live"]')!.textContent).toMatch(/^Live · /);

    setHidden(true);
    await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS * 5);
    expect(calls.length).toBe(3);
    expect(sv.polling).toBe(false);
    expect(document.querySelector('[data-testid="sb-sv-live"]')!.textContent).toBe("Paused while hidden");

    setHidden(false);
    await flush();
    expect(calls.length).toBe(4);
    await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS);
    expect(calls.length).toBe(5);

    sv.stop();
    await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS * 5);
    expect(calls.length).toBe(5);
    expect(sv.active).toBe(false);
    // Visibility changes do not wake a stopped view.
    setHidden(true);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS * 2);
    expect(calls.length).toBe(5);
  });
});

describe("the run screen's Sessions tab", () => {
  function runView(calls: (string | null)[]) {
    const view = createRunView({
      images: { get: () => null, failed: () => false },
      onBack() {},
      onOpenSession() {},
      onSessions: (full: string | null) => {
        calls.push(full);
        return Promise.resolve(airlockSessions("sessions-live", full));
      },
    });
    document.body.replaceChildren(view.el);
    view.update(airlockRun("sessions-live"));
    return view;
  }

  it("shows the tab on every run, polls only while it is the open tab, and stops on tab change", async () => {
    vi.useFakeTimers();
    const calls: (string | null)[] = [];
    const view = runView(calls);
    const tab = document.querySelector('[data-testid="sb-tab-sessions"]') as HTMLElement;
    expect(tab).not.toBe(null);
    expect(tab.textContent).toBe("Sessions");
    expect(calls.length).toBe(0);

    tab.click();
    await flush();
    expect(calls.length).toBe(1);
    expect(view.el.classList.contains("sv-on")).toBe(true);
    expect(document.querySelector('[data-testid="sb-view-title"]')!.textContent).toBe("Sessions");
    expect(tiles().length).toBe(airlockSessions("sessions-live").tiles.length);

    // The run screen's own refresh keeps the same view (and its wide tile).
    tiles()[0].click();
    await flush();
    const wideSid = tiles().find((t) => t.classList.contains("wide"))!.dataset.sid;
    view.update({ ...airlockRun("sessions-live"), activity: [] });
    expect(tiles().find((t) => t.classList.contains("wide"))!.dataset.sid).toBe(wideSid);
    await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS);
    const before = calls.length;
    expect(before).toBeGreaterThanOrEqual(3);

    (document.querySelector('[data-testid="sb-tab-pane"]') as HTMLElement).click();
    expect(view.el.classList.contains("sv-on")).toBe(false);
    await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS * 5);
    expect(calls.length).toBe(before);
    expect(document.querySelector('[data-testid="sb-sessions-view"]')).toBe(null);
  });
});
