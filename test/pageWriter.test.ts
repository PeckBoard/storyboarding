// @vitest-environment happy-dom
//
// Page tests for writer mode (docs/WRITER.md, Page): the helpers, the New run
// form's Write mode, and the run screen of a write run (Write pill, writer
// phases, Shot plan tab with its manuscript excerpt, filmstrip placeholders,
// the Artist session and its view) against the airlock fixture's write-*
// moments.

import { sfwOnly } from "../src/types";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS page module
import { createRunView } from "../page/run.js";
// @ts-expect-error plain JS page module
import { combo, newRunForm } from "../page/forms.js";
// @ts-expect-error plain JS page module
import { artistModels, artistNote, isSourceFile, isWrite, runLine, runPhases, shotState, sourceUrlProblem, spanExcerpt } from "../page/util.js";
// @ts-expect-error fixture module
import { airlockManuscript, airlockRun, PHASES, ROLES, WRITE_PHASES } from "./fixtures/airlock.mjs";

const noImages = { get: () => null, failed: () => false };

function view(data: any) {
  const calls = { session: [] as string[] };
  const v = createRunView({
    images: noImages,
    onBack: () => {},
    onOpenSession: (id: string) => calls.session.push(id),
    onCancel: () => {},
    onSelectReview: () => {},
    onWaive: async () => {},
    onChange: async () => {},
    onSaveBoxes: async () => {},
  });
  document.body.replaceChildren(v.el);
  v.update(data);
  return { v, calls, el: v.el as HTMLElement };
}
const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement;
const qa = (el: HTMLElement, id: string) => [...el.querySelectorAll(`[data-testid="${id}"]`)] as HTMLElement[];
const phaseLabels = (el: HTMLElement) => [...q(el, "sb-phases").querySelectorAll(".ph span")].map((s) => s.textContent);

describe("writer helpers", () => {
  it("shows the writer phases only for write runs, Draw after Environment", () => {
    const review = { mode: "review" };
    const write = { mode: "write" };
    expect(runPhases(review, WRITE_PHASES).map((p: any) => p.id)).toEqual(PHASES.map((p: any) => p.id));
    expect(runPhases({}, WRITE_PHASES).length).toBe(PHASES.length);
    const ids = runPhases(write, WRITE_PHASES).map((p: any) => p.id);
    expect(ids.slice(0, 5)).toEqual(["ingest", "shot_plan", "intake", "environment", "drawing"]);
    // A list without them still gets them for a write run.
    expect(runPhases(write, PHASES).map((p: any) => p.id)).toContain("shot_plan");
    expect(isWrite(write)).toBe(true);
    expect(isWrite(review)).toBe(false);
  });

  it("filters source files and artist models, and checks the URL", () => {
    expect(["a.pdf", "b.DOCX", "c.odt", "d.md", "e.txt", "f.html", "g.epub"].every(isSourceFile)).toBe(true);
    expect(["a.png", "b", "c.md.bak", "notes.doc"].some(isSourceFile)).toBe(false);
    expect(artistModels([{ id: "claude:claude-opus-5-5" }, { id: "codex:gpt-5.5-codex" }, { id: "grok:grok-5" }, { id: "grok:fable-x" }]).map((m: any) => m.id)).toEqual(["codex:gpt-5.5-codex", "grok:grok-5"]);
    expect(sourceUrlProblem("https://example.com/ch4")).toBe("");
    expect(sourceUrlProblem("")).toMatch(/Enter/);
    expect(sourceUrlProblem("ftp://example.com/a")).toMatch(/http/);
    expect(sourceUrlProblem("https://me:pw@example.com/a")).toMatch(/credentials/);
    expect(sourceUrlProblem("https://x.com/" + "a".repeat(2000))).toMatch(/2000/);
    expect(sourceUrlProblem("not a url")).toMatch(/not a URL/);
  });

  it("knows which rows are drawn and cuts a span out of the excerpt", () => {
    const row = { id: "S4-02" };
    expect(shotState(row, 1, { drawn: 2 }, []).drawn).toBe(true);
    expect(shotState(row, 2, { drawn: 2 }, []).drawn).toBe(false);
    expect(shotState({ id: "S4-09", drawn: true, image: "sha" }, 8, { drawn: 0 }, []).image).toBe("sha");
    const pane = { index: 1, label: "S4-02", image: "p" };
    expect(shotState(row, 1, { drawn: 0 }, [pane]).pane).toBe(pane);
    expect(spanExcerpt("abcdef", { start: 1, end: 3 })).toEqual({ text: "bc", cut: false, missing: false });
    expect(spanExcerpt("abcdef", { start: 4, end: 9 })).toEqual({ text: "ef", cut: true, missing: false });
    expect(spanExcerpt("abcdef", { start: 9, end: 12 }).missing).toBe(true);
    expect(spanExcerpt("a".repeat(900), { start: 0, end: 900 }).text.length).toBe(600);
  });

  it("marks a write run in the runs list line", () => {
    const r = airlockRun("write-drawing").run;
    expect(runLine({ ...r, pane_count: 0 })).toBe("writer · 5 drawn · no panes yet · storyboard r0 · environment r7");
  });
});

describe("New run: Write mode", () => {
  const state = {
    folders: [{ id: "f1", name: "chapter4", path: "/w/ch4" }],
    models: [{ id: "claude:claude-opus-5-5", name: "Opus 5.5" }, { id: "codex:gpt-5.5-codex", name: "GPT-5.5 Codex" }, { id: "grok:grok-5", name: "Grok 5" }, { id: "claude:claude-fable-5-2", name: "Fable 5.2" }],
    roles: ROLES,
    defaults: { model: "claude:claude-opus-5-5", batchWindowSec: 60, roundCap: 3 },
    scope_folder: "f1",
  };
  const files = {
    available: true,
    live: true,
    files: [
      { path: "ms/ch4.md", size: 9, kind: "text" },
      { path: "ms/ch4.docx", size: 9, kind: "other" },
      { path: "ms/book.epub", size: 9, kind: "other" },
      { path: "refs/a.png", size: 9, kind: "image" },
    ],
    dirs: [{ path: "boards/ch4", images: 12 }],
  };
  async function form() {
    const submitted: any[] = [];
    const f = newRunForm({ state, loadFiles: async () => files, onSubmit: async (b: any) => submitted.push(b), onCancel: () => {} });
    document.body.replaceChildren(f);
    await new Promise((r) => setTimeout(r, 0));
    const btn = (id: string) => f.querySelector(`[data-testid="${id}"]`) as HTMLElement;
    const options = (id: string) => {
      btn(id).click();
      const out = [...btn(id).parentElement!.querySelectorAll(".cb-opt")].map((o) => (o as HTMLElement).dataset.value);
      btn(id).click();
      return out;
    };
    const pick = (id: string, value: string) => {
      btn(id).click();
      (btn(id).parentElement!.querySelector(`.cb-opt[data-value="${value}"]`) as HTMLElement).click();
    };
    const submit = async () => {
      f.dispatchEvent(new Event("submit"));
      await Promise.resolve();
    };
    return { f, submitted, btn, options, pick, submit };
  }
  const fieldOf = (n: HTMLElement) => n.closest(".fld") as HTMLElement;

  it("starts in Review; Write swaps Manuscript and Storyboard source for Source and Artist model", async () => {
    const { f, btn } = await form();
    expect(btn("sb-new-mode-review").classList.contains("on")).toBe(true);
    expect(fieldOf(btn("sb-new-manuscript")).hidden).toBe(false);
    expect(btn("sb-new-src").hidden).toBe(true);
    expect(fieldOf(btn("sb-new-artist")).hidden).toBe(true);
    btn("sb-new-mode-write").click();
    expect(btn("sb-new-mode-write").getAttribute("aria-checked")).toBe("true");
    expect(fieldOf(btn("sb-new-manuscript")).hidden).toBe(true);
    expect(fieldOf(btn("sb-new-source")).hidden).toBe(true);
    expect(btn("sb-new-src").hidden).toBe(false);
    expect(fieldOf(btn("sb-new-artist")).hidden).toBe(false);
    // The URL is the only new typed field, and it is not a plain text input.
    expect(f.querySelectorAll('input[type="text"]').length).toBe(1);
    expect(f.querySelectorAll('input[type="url"]').length).toBe(1);
  });

  it("offers only document files and codex:/grok: models, as dropdowns", async () => {
    const { f, btn, options } = await form();
    btn("sb-new-mode-write").click();
    expect(options("sb-new-doc")).toEqual(["ms/ch4.md", "ms/ch4.docx", "ms/book.epub"]);
    expect(options("sb-new-artist")).toEqual(["codex:gpt-5.5-codex", "grok:grok-5"]);
    expect(f.querySelector("label .cb")).toBe(null);
    expect(f.textContent).not.toMatch(/fable/i);
  });

  it("says what the picked artist model's provider lets it draw", async () => {
    const { btn, pick } = await form();
    btn("sb-new-mode-write").click();
    const note = btn("sb-artist-note");
    expect(note.hidden).toBe(true);
    pick("sb-new-artist", "codex:gpt-5.5-codex");
    expect([note.hidden, note.querySelector(".k")!.textContent]).toEqual([false, "SFW only"]);
    pick("sb-new-artist", "grok:grok-5");
    expect(note.querySelector(".k")!.textContent).toBe("Allows more, by its own rules");
    expect(note.children).toHaveLength(2);
    // Page and prompts go by the same rule.
    for (const id of ["codex:a", "grok:b"]) expect(artistNote(id)!.label === "SFW only").toBe(sfwOnly(id));
  });

  it("posts mode, source {path} and artist_model, without manuscript or storyboard_source", async () => {
    const { f, btn, pick, submit, submitted } = await form();
    btn("sb-new-mode-write").click();
    (btn("sb-new-title") as HTMLInputElement).value = "Chapter 4";
    await submit();
    expect(submitted).toEqual([]);
    expect(f.querySelector('[data-testid="sb-new-error"]')!.textContent).toContain("the source file");
    expect(f.querySelector('[data-testid="sb-new-error"]')!.textContent).toContain("an artist model");
    pick("sb-new-doc", "ms/ch4.docx");
    pick("sb-new-artist", "grok:grok-5");
    await submit();
    expect(submitted.length).toBe(1);
    expect(submitted[0]).toMatchObject({ mode: "write", folder_id: "f1", title: "Chapter 4", source: { path: "ms/ch4.docx" }, artist_model: "grok:grok-5", model: "claude:claude-opus-5-5" });
    expect("manuscript" in submitted[0]).toBe(false);
    expect("storyboard_source" in submitted[0]).toBe(false);
    expect(submitted[0].settings.roles.length).toBe(11);
  });

  it("takes a URL instead, and refuses one with credentials", async () => {
    const { f, btn, pick, submit, submitted } = await form();
    btn("sb-new-mode-write").click();
    (btn("sb-new-title") as HTMLInputElement).value = "Chapter 4";
    pick("sb-new-artist", "codex:gpt-5.5-codex");
    const url = btn("sb-new-src-url") as HTMLInputElement;
    url.checked = true;
    url.dispatchEvent(new Event("change"));
    expect((btn("sb-new-src-file") as HTMLInputElement).checked).toBe(false);
    expect(btn("sb-new-url").parentElement!.hidden).toBe(false);
    expect(btn("sb-new-doc").closest(".srcin")!.hasAttribute("hidden")).toBe(true);
    (btn("sb-new-url") as HTMLInputElement).value = "https://me:pw@example.com/ch4";
    await submit();
    expect(submitted).toEqual([]);
    expect(f.querySelector('[data-testid="sb-new-error"]')!.textContent).toContain("credentials");
    (btn("sb-new-url") as HTMLInputElement).value = "https://example.com/ch4";
    await submit();
    expect(submitted[0]).toMatchObject({ mode: "write", source: { url: "https://example.com/ch4" }, artist_model: "codex:gpt-5.5-codex" });
  });

  it("Review mode posts as before", async () => {
    const { btn, pick, submit, submitted } = await form();
    (btn("sb-new-title") as HTMLInputElement).value = "Chapter 4";
    pick("sb-new-manuscript", "ms/ch4.md");
    pick("sb-new-source", "boards/ch4");
    await submit();
    expect(submitted[0]).toMatchObject({ mode: "review", manuscript: "ms/ch4.md", storyboard_source: "boards/ch4" });
    expect("source" in submitted[0]).toBe(false);
    expect("artist_model" in submitted[0]).toBe(false);
  });
});

describe("write run screen", () => {
  it("a review run shows no writer bits", () => {
    const { el } = view(airlockRun("change"));
    expect(q(el, "sb-pill-mode")).toBe(null);
    expect(q(el, "sb-tab-plan").hidden).toBe(true);
    expect(phaseLabels(el)).not.toContain("Draw");
    expect(qa(el, "sb-session").some((r) => r.dataset.role === "artist")).toBe(false);
  });

  it("write-plan: Write pill, writer phases, opens on the Shot plan with every row undrawn", () => {
    const { el } = view(airlockRun("write-plan"));
    expect(q(el, "sb-pill-mode").textContent).toBe("Write");
    expect(q(el, "sb-pill-drawn").textContent).toBe("Drawn 0/12");
    expect(q(el, "sb-pill-sb")).toBe(null); // no storyboard revision yet
    expect(phaseLabels(el).slice(0, 5)).toEqual(["Ingest", "Plan", "Intake", "Environment", "Draw"]);
    expect(q(el, "sb-phases").querySelector(".ph.on")!.textContent).toBe("Environment");
    expect(q(el, "sb-tab-plan").hidden).toBe(false);
    expect(q(el, "sb-view-title").textContent).toBe("Shot plan");
    const rows = qa(el, "sb-shot");
    expect(rows.length).toBe(12);
    expect(rows[0].textContent).toContain("S4-01");
    expect(rows.every((r) => r.querySelector(".k.pend"))).toBe(true);
    expect(qa(el, "sb-thumb-shot").length).toBe(12);
    expect(qa(el, "sb-thumb-shot").every((t) => t.classList.contains("ph"))).toBe(true);
    const artist = qa(el, "sb-session").find((r) => r.dataset.role === "artist")!;
    expect(artist.textContent).toContain("Artist");
    expect(artist.textContent).toContain("Not started");
    expect(el.textContent).not.toMatch(/undefined|NaN|\[object/);
  });

  it("write-drawing: the artist is live on S4-06; drawn rows tick, the current one says Drawing", () => {
    const { el } = view(airlockRun("write-drawing"));
    expect(q(el, "sb-phases").querySelector(".ph.on")!.textContent).toBe("Draw");
    const rows = qa(el, "sb-shot");
    expect(rows.filter((r) => r.querySelector(".k.ok")).length).toBe(5);
    expect(rows[5].classList.contains("on")).toBe(true);
    expect(rows[5].textContent).toContain("Drawing");
    // Rooms and cast read from the environment model.
    expect(rows[2].textContent).toContain("Corridor C");
    expect(rows[2].textContent).toContain("Mara, Ilo");
    const thumbs = qa(el, "sb-thumb-shot");
    expect(thumbs[5].classList.contains("scan")).toBe(true);
    expect(thumbs[5].textContent).toContain("Drawing");
    const artist = qa(el, "sb-session").find((r) => r.dataset.role === "artist")!;
    expect(artist.querySelector(".av.live")).toBeTruthy();
    expect(artist.textContent).toContain("S4-06");
    expect(artist.querySelectorAll(".dots i.o").length).toBe(5);
    expect(artist.querySelectorAll(".dots i.w").length).toBe(1);
    expect(q(el, "sb-cap").textContent).toContain("Artist drawing S4-06");
  });

  it("hovering a row shows its manuscript passage, or says it lies past the excerpt", () => {
    const d = airlockRun("write-drawing");
    const { el } = view(d);
    const rows = qa(el, "sb-shot");
    rows[2].dispatchEvent(new Event("mouseenter"));
    const tip = q(el, "sb-plan-tip");
    expect(tip.hidden).toBe(false);
    const span = d.shot_plan[2].manuscript_span;
    expect(tip.textContent).toContain(`${span.start}–${span.end}`);
    expect(tip.textContent).toContain(airlockManuscript().text.slice(span.start, span.start + 30));
    rows[2].dispatchEvent(new Event("mouseleave"));
    expect(tip.hidden).toBe(true);
    rows[11].dispatchEvent(new Event("focus"));
    expect(tip.textContent).toContain("past the manuscript excerpt");
  });

  it("a placeholder opens its row in the Shot plan", () => {
    const { el } = view(airlockRun("write-drawing"));
    q(el, "sb-tab-pane").click();
    expect(q(el, "sb-empty").textContent).toContain("drawn 5 of 12");
    qa(el, "sb-thumb-shot")[8].click();
    expect(q(el, "sb-view-title").textContent).toBe("Shot plan");
    expect(qa(el, "sb-shot")[8].classList.contains("hl")).toBe(true);
  });

  it("the Artist view shows the current pane, the drawn count and the latest image", () => {
    const { el, calls } = view(airlockRun("write-drawing"));
    qa(el, "sb-session").find((r) => r.dataset.role === "artist")!.click();
    const lens = q(el, "sb-lens");
    expect(lens.dataset.role).toBe("artist");
    expect(q(el, "sb-view-title").textContent).toBe("Artist · drawing view");
    for (const t of ["5/12", "Drawn", "Now drawing · S4-06", "They move into the corridor", "Latest image · S4-05", "Mara: Got it.", "On S4-06"]) expect(lens.textContent).toContain(t);
    expect(lens.textContent).not.toMatch(/undefined|NaN|\[object/);
    q(el, "sb-lens-open").click();
    expect(calls.session).toEqual(["sess-artist"]);
    q(el, "sb-lens-back").click();
    expect(q(el, "sb-lens")).toBe(null);
  });

  it("write-review: panes are in, every row drawn; a row click opens its pane", () => {
    const { el } = view(airlockRun("write-review"));
    expect(q(el, "sb-pill-drawn")).toBe(null);
    expect(q(el, "sb-view-title").textContent).toMatch(/^Pane /); // panes exist: no auto Shot plan
    expect(qa(el, "sb-thumb").length).toBe(12);
    expect(qa(el, "sb-thumb-shot").length).toBe(0);
    const artist = qa(el, "sb-session").find((r) => r.dataset.role === "artist")!;
    expect(artist.textContent).toContain("Drawn");
    expect(qa(el, "sb-session").length).toBe(14); // orchestrator, builder, artist, 11 reviewers
    q(el, "sb-tab-plan").click();
    const rows = qa(el, "sb-shot");
    expect(rows.every((r) => r.querySelector(".k.ok"))).toBe(true);
    rows[3].click();
    expect(q(el, "sb-view-title").textContent).toBe("Pane S4-04");
    qa(el, "sb-session").find((r) => r.dataset.role === "artist")!.click();
    expect(q(el, "sb-lens").textContent).toContain("All drawn");
    expect(q(el, "sb-lens").textContent).toContain("Every pane is drawn.");
  });
});

describe("real-run page fixes", () => {
  it("the environment builder's row shows no model rather than a guessed one", () => {
    // The builder is a subagent the orchestrator spawns with whatever model it
    // picks; the plugin never learns it, so the run's model would be a guess.
    const d = airlockRun("write-review");
    const { el } = view(d);
    const builder = qa(el, "sb-session").find((r) => r.dataset.role === "environment_builder")!;
    expect(builder.querySelector("small")!.textContent).toBe("— · builder");
    expect(builder.textContent).not.toContain(d.run.model);
  });

  it("a needs-owner run shows why it paused", () => {
    const d = airlockRun("write-drawing");
    d.run.status = "needs-owner";
    d.run.owner_reason = "The artist has not handed in S4-06 — open its session";
    const { el } = view(d);
    expect(el.textContent).toContain("Paused for you: The artist has not handed in S4-06");
  });

  it("a dropdown pick takes even when the list repaints between press and release", () => {
    let picked: any = null;
    const c = combo({ options: [{ value: "a", label: "A" }, { value: "b", label: "B" }], onChange: (v: any) => (picked = v), testid: "cb" });
    document.body.replaceChildren(c.el);
    (c.el.querySelector(".cb-btn") as HTMLElement).click();
    const row = c.el.querySelector('.cb-opt[data-value="b"]') as HTMLElement;
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    row.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true); // the search box keeps focus: no blur, no close
    // A poll refreshes the options while the button is held: the row is replaced.
    c.setOptions([{ value: "a", label: "A" }, { value: "b", label: "B" }]);
    expect(row.isConnected).toBe(false);
    // The click then lands on the list itself (the common ancestor).
    (c.el.querySelector(".cb-list") as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(picked).toBe("b");
    expect(c.get()).toBe("b");
    // A plain click on a row picks too, and a click on the empty list does not.
    (c.el.querySelector(".cb-btn") as HTMLElement).click();
    (c.el.querySelector('.cb-opt[data-value="a"]') as HTMLElement).click();
    expect(c.get()).toBe("a");
    (c.el.querySelector(".cb-btn") as HTMLElement).click();
    (c.el.querySelector(".cb-list") as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(c.get()).toBe("a");
  });
});
