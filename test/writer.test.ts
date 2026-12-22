// Write mode (docs/WRITER.md) end to end over the fake host, through the real
// hook dispatch: sbr_start validation in both modes, each write tool's
// validation and phase transition, the artist's drawing loop into round 1,
// the artist watchdog and a redraw that comes back as one change.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { tick } from "../src/flow";
import { getDrawing, getLedger, getPanes, getRun, getSessionIndex, listChanges, putDrawing, putEnv, putLedger, putReview, putRun } from "../src/store";
import { seedEntry } from "./ledgerSeed";
import { LIMITS, emptyEnv } from "../src/types";
import { PNG_1X1, runHost, setHandlers } from "./fakeHost";
import { commitLooks } from "./looksSeed";
import { USER, call, err, ok, review, reviews, run } from "./seed";

const API = "/api/plugin-ui/storyboarding";
const ORC = { sessionId: "s1" };
const ARTIST = { sessionId: "s2" };
const CODEX = "codex:gpt-5.5";
const TEXT = "Mara keys the airlock. ILO: Seal it. The hatch groans shut.";

type Host = ReturnType<typeof runHost>;

function writeHost(): Host {
  const host = runHost({}, {}, {});
  const models = (host.handlers.peckboard_list_models as any)().models;
  host.handlers.peckboard_list_models = () => ({
    models: [...models, { id: CODEX, display_name: "GPT-5.5", provider: "codex", account_id: null, thinking: true, tier: 4 }],
  });
  setHandlers(host.handlers);
  return host;
}

const START = {
  folder_id: "f1",
  title: "Chapter 1 — Airlock",
  mode: "write",
  source: { path: "chapters/ch1.docx" },
  artist_model: CODEX,
  settings: { roles: ["dialogue", "anatomy"], batchWindowSec: 60, roundCap: 3, autonomous: false },
};

function startWrite(host: Host, extra: Record<string, unknown> = {}): string {
  const r = ok("sbr_start", { ...START, ...extra }, USER);
  return r.run.id as string;
}

function work(runId: string): string {
  return `.storyboards/${runId}`;
}

function row(id: string, start: number, end: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    beat: `Beat of ${id}`,
    manuscript_span: { start, end },
    shot: "MS",
    cast: ["mara"],
    dialogue: [{ speaker: "ILO", line: "Seal it." }],
    action: `Action of ${id}`,
    prompt: `Draw ${id}`,
    ...extra,
  };
}

/// A distinct image per tag: the 1×1 PNG with the tag appended after IEND, so
/// every pane's file has its own content hash.
function png(tag: string): string {
  return Buffer.concat([Buffer.from(PNG_1X1, "base64"), Buffer.from(tag)]).toString("base64");
}

/// A write run through the manuscript and the shot plan, with an environment
/// revision committed (env_rev written straight to the run: the env tools are
/// review mode's and covered by envTools.test.ts).
function seedPlanned(ids = ["S1-01", "S1-02"]): { host: Host; runId: string; ids: string[] } {
  const host = writeHost();
  const runId = startWrite(host);
  host.texts[`${work(runId)}/manuscript.md`] = TEXT;
  ok("sbr_manuscript_set", { run_id: runId, path: `${work(runId)}/manuscript.md`, chars: TEXT.length });
  ok("sbr_shot_plan_set", { run_id: runId, panes: ids.map((id, i) => row(id, i * 10, i * 10 + 10)) });
  const r = getRun(runId)!;
  r.env_rev = 1;
  putRun(r);
  putEnv({
    ...emptyEnv(runId, 1, new Date().toISOString()),
    committed: true,
    characters: [{ id: "mara", name: "Mara", heightM: 1.7, colour: "#ff8fb1" }],
    positions: { "0": { mara: { x: 1, y: 2, facingDeg: 90 } } },
    cameras: { "0": { x: 0, y: 0, z: 1.6, yawDeg: 0, pitchDeg: 0, fovDeg: 50, aspect: 1.78 } },
  });
  commitLooks(runId);
  for (const id of ids) host.files[`${work(runId)}/panes/${id}.png`] = png(id);
  return { host, runId, ids };
}

function drawAll(runId: string, ids: string[]): any {
  let last: any = null;
  for (const id of ids) last = ok("sbr_pane_drawn", { run_id: runId, pane_id: id, path: `${work(runId)}/panes/${id}.png` }, ARTIST);
  return last;
}

function ended(sid: string): any {
  const out = JSON.parse(dispatch("session.agent.ended", { session_id: sid, outcome: "completed" }));
  return out.payload;
}

function endedWith(sid: string, outcome: string, reason: string): any {
  return JSON.parse(dispatch("session.agent.ended", { session_id: sid, outcome, reason })).payload;
}

function page(path: string, query = ""): any {
  const out = JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}${path}`, query }));
  return JSON.parse(out.payload.body);
}

// ── sbr_start ───────────────────────────────────────────────────────────────

describe("sbr_start in write mode", () => {
  it("creates a write run in ingest with its work folder as the storyboard source", () => {
    const host = writeHost();
    const runId = startWrite(host);
    const r = run(runId);
    expect(r).toMatchObject({
      mode: "write",
      status: "intake",
      phase: "ingest",
      source: { kind: "file", path: "chapters/ch1.docx" },
      artist_model: CODEX,
      artist_session_id: null,
      manuscript: "",
      storyboard_source: `${work(runId)}/panes`,
      manuscript_rev: 0,
      shot_plan_rev: 0,
      drawn: 0,
    });
    expect(host.sessions[0].input.name).toBe("Storyboard writer: Chapter 1 — Airlock");
    expect(host.sent[0].session_id).toBe("s1");
  });

  it("takes a URL source", () => {
    const host = writeHost();
    const runId = startWrite(host, { source: { url: "https://example.com/ch1.html" } });
    expect(run(runId).source).toEqual({ kind: "url", url: "https://example.com/ch1.html" });
  });

  it("names what is wrong with source, artist_model and the review-mode fields", () => {
    writeHost();
    const e = (extra: Record<string, unknown>) => err("sbr_start", { ...START, ...extra }, USER);
    expect(e({ source: undefined })).toContain("source is required in write mode");
    expect(e({ source: { path: "a.md", url: "https://x.y" } })).toContain("exactly one of path or url");
    expect(e({ source: { file: "a.md" } })).toContain("unknown field source.file");
    expect(e({ source: { path: "a.png" } })).toContain("source.path must be a pdf, docx, odt, md, txt, html, epub file");
    expect(e({ source: { path: "/etc/a.md" } })).toContain("not an absolute path");
    expect(e({ source: { url: "ftp://x.y/a" } })).toContain("must be an http:// or https:// URL");
    expect(e({ source: { url: "https://me:pw@x.y/a" } })).toContain("must not carry credentials");
    expect(e({ source: { url: `https://x.y/${"a".repeat(2001)}` } })).toContain("over the limit of 2000");
    expect(e({ manuscript: "m.md" })).toContain("manuscript is not taken in write mode");
    expect(e({ storyboard_source: "boards" })).toContain("storyboard_source is not taken in write mode");
    expect(e({ artist_model: undefined })).toContain("artist_model is required in write mode");
    expect(e({ artist_model: "claude:claude-opus-5" })).toContain("cannot draw");
    expect(e({ artist_model: "grok:grok-9" })).toContain("artist_model 'grok:grok-9' is not available");
    expect(e({ mode: "draw" })).toContain("mode must be one of review, write");
  });
});

describe("sbr_start in review mode", () => {
  it("is unchanged: manuscript and storyboard_source required, no mode field stored", () => {
    writeHost();
    const base = { folder_id: "f1", title: "T", manuscript: "m.md", storyboard_source: "boards" };
    const r = ok("sbr_start", base, USER);
    expect(r.run.phase).toBe("intake");
    expect(r.run.mode).toBeUndefined();
    expect("source" in r.run).toBe(false);
    const explicit = ok("sbr_start", { ...base, mode: "review" }, USER);
    expect(explicit.run.mode).toBeUndefined();
    expect(err("sbr_start", { folder_id: "f1", title: "T", storyboard_source: "b" }, USER)).toContain(
      "manuscript is required",
    );
    expect(err("sbr_start", { ...base, source: { path: "a.md" } }, USER)).toContain(
      "source is only taken in write mode",
    );
    expect(err("sbr_start", { ...base, artist_model: CODEX }, USER)).toContain(
      "artist_model is only taken in write mode",
    );
  });
});

// ── sbr_manuscript_set ──────────────────────────────────────────────────────

describe("sbr_manuscript_set", () => {
  it("reads the file, stores an excerpt and moves to the shot plan", () => {
    const host = writeHost();
    const runId = startWrite(host);
    const path = `${work(runId)}/manuscript.md`;
    host.texts[path] = TEXT;
    const r = ok("sbr_manuscript_set", { run_id: runId, path, chars: TEXT.length, title: "Airlock" });
    expect(r).toMatchObject({ manuscript_rev: 1, chars_read: TEXT.length, phase: "shot_plan" });
    expect(run(runId)).toMatchObject({ manuscript: path, manuscript_rev: 1, phase: "shot_plan" });
    expect(page("/run", `id=${runId}`).manuscript_excerpt).toBe(TEXT);
  });

  it("refuses a bad call by name", () => {
    const host = writeHost();
    const runId = startWrite(host);
    const path = `${work(runId)}/manuscript.md`;
    expect(err("sbr_manuscript_set", { run_id: runId, path: "x.txt", chars: 3 })).toContain("must be the Markdown file");
    expect(err("sbr_manuscript_set", { run_id: runId, path, chars: 3 })).toContain("could not be read");
    host.texts[path] = "   \n";
    expect(err("sbr_manuscript_set", { run_id: runId, path, chars: 3 })).toContain("is empty");
    host.texts[path] = TEXT;
    expect(err("sbr_manuscript_set", { run_id: "other", path, chars: 3 })).toContain("cannot set the manuscript on run other");
    expect(err("sbr_manuscript_set", { path, chars: 3 })).toContain("run_id is required");
    expect(err("sbr_manuscript_set", { run_id: runId, path, chars: 0 })).toContain("chars must be a whole number");
    expect(err("sbr_manuscript_set", { run_id: runId, path, chars: 3 }, USER)).toContain(
      "only a storyboarding run's own sessions",
    );
  });

  it("is refused on a review-mode run", () => {
    writeHost();
    const r = ok("sbr_start", { folder_id: "f1", title: "T", manuscript: "m.md", storyboard_source: "b" }, USER);
    expect(err("sbr_manuscript_set", { run_id: r.run.id, path: "m.md", chars: 3 })).toContain(
      "for write-mode runs only",
    );
  });
});

// ── sbr_shot_plan_set ───────────────────────────────────────────────────────

describe("sbr_shot_plan_set", () => {
  function ready(): { host: Host; runId: string } {
    const host = writeHost();
    const runId = startWrite(host);
    host.texts[`${work(runId)}/manuscript.md`] = TEXT;
    return { host, runId };
  }

  it("needs the manuscript first", () => {
    const { runId } = ready();
    expect(err("sbr_shot_plan_set", { run_id: runId, panes: [row("S1-01", 0, 5)] })).toContain(
      "sbr_shot_plan_set belongs to phase shot_plan or environment",
    );
  });

  it("validates every row strictly", () => {
    const { runId } = ready();
    ok("sbr_manuscript_set", { run_id: runId, path: `${work(runId)}/manuscript.md`, chars: TEXT.length });
    const e = (panes: unknown) => err("sbr_shot_plan_set", { run_id: runId, panes });
    expect(e([])).toContain("panes is required");
    expect(e([row("S1/01", 0, 5)])).toContain("panes[0].id must be letters, digits");
    expect(e([row("S1-01", 0, 5), row("S1-01", 5, 9)])).toContain("panes[1].id 'S1-01' is used by an earlier pane");
    expect(e([row("S1-01", 5, 5)])).toContain("panes[0].manuscript_span.end must be after start");
    expect(e([row("S1-01", 0, TEXT.length + 1)])).toContain("panes[0].manuscript_span.end must be a whole number from 0 to");
    expect(e([row("S1-01", 0, 5, { shot: "WIDE" })])).toContain("panes[0].shot must be one of ECU, CU");
    expect(e([row("S1-01", 0, 5, { colour: "red" })])).toContain("unknown field panes[0].colour");
    expect(e([row("S1-01", 0, 5, { dialogue: [{ speaker: "A" }] })])).toContain("panes[0].dialogue[0].line is required");
    expect(e([row("S1-01", 0, 5, { cast: ["bad id"] })])).toContain("panes[0].cast[0] must be an id");
    expect(e([row("S1-01", 0, 5, { prompt: "" })])).toContain("panes[0].prompt must not be empty");
  });

  it("stores the plan and moves to the environment", () => {
    const { runId } = ready();
    ok("sbr_manuscript_set", { run_id: runId, path: `${work(runId)}/manuscript.md`, chars: TEXT.length });
    const r = ok("sbr_shot_plan_set", { run_id: runId, panes: [row("S1-01", 0, 10), row("S1-02", 10, 20, { camera_id: null })] });
    expect(r).toMatchObject({ shot_plan_rev: 1, count: 2, parts: 1, phase: "environment" });
    expect(run(runId)).toMatchObject({ shot_plan_rev: 1, phase: "environment", drawn: 0 });
    const plan = page("/run", `id=${runId}`).shot_plan;
    expect(plan.map((p: any) => p.id)).toEqual(["S1-01", "S1-02"]);
    expect(plan[0]).toMatchObject({ camera_id: null, room_id: null, props: [], cast: ["mara"] });
    // A re-plan before drawing makes a new revision.
    expect(ok("sbr_shot_plan_set", { run_id: runId, panes: [row("S1-01", 0, 10)] }).shot_plan_rev).toBe(2);
  });
});

// ── sbr_draw_start ──────────────────────────────────────────────────────────

describe("sbr_draw_start", () => {
  it("needs a committed environment", () => {
    const { runId } = seedPlanned();
    const r = getRun(runId)!;
    r.env_rev = 0;
    putRun(r);
    expect(err("sbr_draw_start", { run_id: runId })).toContain("commit the environment model first");
  });

  it("creates and indexes the artist, briefs pane 1 and moves to drawing", () => {
    const { host, runId } = seedPlanned();
    const r = ok("sbr_draw_start", { run_id: runId });
    expect(r).toMatchObject({ artist_session_id: "s2", panes: 2, phase: "drawing" });
    expect(host.sessions[1].input).toMatchObject({ folder_id: "f1", model: CODEX });
    expect(getSessionIndex("s2")).toMatchObject({ run_id: runId, role: "artist", review_id: null });
    expect(run(runId)).toMatchObject({ artist_session_id: "s2", phase: "drawing", drawn: 0 });
    const brief = host.sent[host.sent.length - 1];
    expect(brief.session_id).toBe("s2");
    expect(brief.text).toContain("S1-01");
    // The environment's camera and positions for pane 0 ride along.
    expect(brief.text).toContain("camera at (0, 0, 1.6) m");
    expect(brief.text).toContain("Mara at (1, 2) facing 90°");
    expect(err("sbr_draw_start", { run_id: runId })).toContain("drawing already started");
    // Write mode registers panes and starts round 1 itself.
    expect(err("sbr_set_panes", { panes: [{ label: "A", image: "a.png" }] })).toContain("write-mode run");
    expect(err("sbr_phase", { phase: "review" })).toContain("round 1 starts by itself");
    expect(err("sbr_phase", { phase: "ingest" })).toContain("is set by its own tool");
  });
});

// ── sbr_pane_drawn and round 1 ──────────────────────────────────────────────

describe("sbr_pane_drawn", () => {
  it("refuses the wrong caller, pane, path or file", () => {
    const { host, runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    const p = `${work(runId)}/panes/S1-01.png`;
    expect(err("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: p })).toContain(
      "is the orchestrator of run",
    );
    expect(err("sbr_pane_drawn", { run_id: runId, pane_id: "S9-99", path: p }, ARTIST)).toContain("not in the shot plan");
    expect(err("sbr_pane_drawn", { run_id: runId, pane_id: "S1-02", path: p }, ARTIST)).toContain(
      "the pane you were briefed on is S1-01",
    );
    expect(err("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: "art/S1-01.png" }, ARTIST)).toContain(
      `path must be under ${work(runId)}/panes/`,
    );
    expect(err("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/S1-01.gif` }, ARTIST)).toContain(
      "must be a png, jpg, jpeg, webp image",
    );
    expect(err("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/x.png` }, ARTIST)).toContain(
      "could not be read",
    );
    expect(run(runId).drawn).toBe(0);
    expect(host.sent.filter((m) => m.session_id === "s2").length).toBe(1);
  });

  it("draws pane by pane, then registers the panes and starts round 1 by itself", () => {
    const { host, runId, ids } = seedPlanned(["S1-01", "S1-02", "S1-03"]);
    ok("sbr_draw_start", { run_id: runId });
    const first = ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/S1-01.png` }, ARTIST);
    expect(first).toMatchObject({ accepted: "S1-01", drawn: 1, total: 3, next_pane: "S1-02" });
    expect(first.next).toContain("End this turn now");
    // The next brief is NOT sent from inside the tool call (a per-turn
    // provider would get it in the tool result): it goes out at the turn end.
    expect(host.sent.filter((m) => m.session_id === "s2").length).toBe(1);
    expect(ended("s2")).toMatchObject({ progress: true, briefed: "S1-02" });
    expect(host.sent[host.sent.length - 1]).toMatchObject({ session_id: "s2" });
    expect(host.sent[host.sent.length - 1].text).toContain("Pane 2 of 3: S1-02");
    expect(host.sent[host.sent.length - 1].text).toContain(`LOOK at ${work(runId)}/panes/S1-01.jpg`);
    expect(host.sent[host.sent.length - 1].text).toContain("S1-02");
    // GET run shows the drawn image before the panes are registered.
    const mid = page("/run", `id=${runId}`);
    expect(mid.run.drawn).toBe(1);
    expect(mid.drawing.current).toBe("S1-02");
    expect(mid.drawing.drawn["S1-01"].sha).toBeTruthy();
    expect(mid.shot_plan.map((p: any) => p.drawn)).toEqual([true, false, false]);
    expect(mid.shot_plan[0].image).toBe(mid.drawing.drawn["S1-01"].sha);
    expect(mid.shot_plan[1].image).toBeNull();
    expect(mid.phases.map((p: any) => p.id).slice(0, 5)).toEqual(["ingest", "shot_plan", "intake", "environment", "drawing"]);
    expect(mid.panes).toEqual([]);

    const last = drawAll(runId, ids.slice(1));
    expect(last).toMatchObject({ drawn: 3, next_pane: null, sb_rev: 1 });
    const after = run(runId);
    expect(after).toMatchObject({ status: "reviewing", phase: "review", sb_rev: 1, pane_count: 3, drawn: 3 });
    const panes = getPanes(runId, 1);
    expect(panes.map((p) => p.label)).toEqual(ids);
    expect(panes[0]).toMatchObject({ index: 0, scene: "S1", image_path: `${work(runId)}/panes/S1-01.png` });
    const rs = reviews(runId);
    expect(rs.length).toBe(1);
    expect(rs[0]).toMatchObject({ kind: "full", status: "running", scope: [0, 1, 2], sb_rev: 1, env_rev: 1 });
    expect(host.sent.some((m) => m.session_id === "s1" && m.text.includes(rs[0].id))).toBe(true);
    expect(last.review_id).toBe(rs[0].id);
    expect(err("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/S1-01.png` }, ARTIST)).toContain(
      "no pane is waiting for a drawing",
    );
    // The reviewers then work exactly as in review mode.
    const brief = ok("sbr_brief", { review_id: rs[0].id, role: "dialogue" }, { sessionId: "rev-dialogue-1" });
    expect(brief.review.scope).toEqual([0, 1, 2]);
  });
});

// ── The artist watchdog ─────────────────────────────────────────────────────

describe("the artist watchdog", () => {
  it("asks for the pane after the image turn, nudges once, then pauses the run for the owner", () => {
    const { host, runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    expect(ended("s2")).toMatchObject({ nudged: true, image_turn: true });
    expect(host.sent[host.sent.length - 1].text).toContain("sbr_pane_drawn");
    expect(ended("s2")).toMatchObject({ nudged: true, image_turn: false });
    expect(run(runId).status).toBe("intake");
    const sent = host.sent.length;
    expect(ended("s2")).toMatchObject({ paused: true });
    const r = run(runId);
    expect(r.status).toBe("needs-owner");
    expect(r.error).toBeNull();
    expect(r.owner_reason).toContain("The artist has not handed in S1-01");
    expect(r.owner_reason).toContain("waiting for a command approval (approve magick/ffmpeg 'always')");
    expect(r.owner_pause).toMatchObject({ kind: "artist_silent", session_id: "s2", resume_status: "intake" });
    // No more nudges while paused, and the orchestrator is left alone too.
    expect(ended("s2")).toMatchObject({ paused: true });
    expect(ended("s1")).toMatchObject({ live: false });
    expect(host.sent.length).toBe(sent);
    expect(run(runId).status).toBe("needs-owner");
    // The page shows why.
    expect(page("/run", `id=${runId}`).run.owner_reason).toContain("S1-01");
  });

  it("autonomous: a silent artist is replaced twice with what it still owes, then the run fails with a partial report", () => {
    const { host, runId } = seedPlanned();
    const r = getRun(runId)!;
    putRun({ ...r, settings: { ...r.settings, autonomous: true } });
    ok("sbr_draw_start", { run_id: runId });
    let sid = getRun(runId)!.artist_session_id!;
    const seen = [sid];
    for (let n = 1; n <= 2; n++) {
      ended(sid);
      ended(sid);
      expect(ended(sid)).toMatchObject({ replaced: true });
      sid = getRun(runId)!.artist_session_id!;
      expect(seen).not.toContain(sid);
      seen.push(sid);
      const brief = host.sent.filter((m) => m.session_id === sid).pop()!.text;
      expect(brief).toContain("Still owed: S1-01");
      expect(brief).toContain("Pane 1 of 2: S1-01");
    }
    // The fresh one works: it draws, and the next brief comes to it.
    ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/S1-01.png` }, { sessionId: sid });
    ended(sid);
    for (let i = 0; i < 3; i++) ended(sid);
    expect(getRun(runId)).toMatchObject({ status: "failed", error: expect.stringContaining("the artist could not be kept running (2 replacements)") });
    expect(host.docs[`report/${runId}`]).toMatchObject({ partial: true, outcome: null, models: { artist: CODEX } });
  });

  it("picks a paused run back up when the artist hands the pane in", () => {
    const { host, runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    for (let i = 0; i < LIMITS.artistIdleEnds; i++) ended("s2");
    expect(run(runId).status).toBe("needs-owner");
    ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/S1-01.png` }, ARTIST);
    const r = run(runId);
    expect(r).toMatchObject({ status: "intake", phase: "drawing", owner_reason: null, owner_pause: null, drawn: 1 });
    // The next brief goes out at the turn end as usual.
    expect(ended("s2")).toMatchObject({ progress: true, briefed: "S1-02" });
    expect(host.sent[host.sent.length - 1].text).toContain("Pane 2 of 2: S1-02");
    // And the last pane still starts round 1.
    ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-02", path: `${work(runId)}/panes/S1-02.png` }, ARTIST);
    expect(run(runId)).toMatchObject({ status: "reviewing", phase: "review" });
  });

  it("pauses on a usage-limit crash without nudging, and resumes on the next hand-in", () => {
    const { host, runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    const sent = host.sent.length;
    expect(endedWith("s2", "crashed", "You've hit your usage limit. Try again at 5pm.")).toMatchObject({
      usage_limit: true,
      paused: true,
    });
    expect(host.sent.length).toBe(sent);
    const r = run(runId);
    expect(r.status).toBe("needs-owner");
    expect(r.owner_reason).toBe("Artist hit a usage limit: You've hit your usage limit. Try again at 5pm.");
    expect(getSessionIndex("s2")!.idle_ends).toBe(0);
    ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/S1-01.png` }, ARTIST);
    expect(run(runId).status).toBe("intake");
  });

  it("an ordinary crash still counts as a silent turn", () => {
    const { runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    expect(endedWith("s2", "crashed", "process exited with code 1")).toMatchObject({ nudged: true });
    expect(run(runId).status).toBe("intake");
  });

  it("resets after a pane is handed in, and keeps the orchestrator waiting meanwhile", () => {
    const { host, runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    ended("s2");
    ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/S1-01.png` }, ARTIST);
    expect(ended("s2")).toMatchObject({ progress: true });
    expect(getSessionIndex("s2")!.idle_ends).toBe(0);
    // The orchestrator ends turns while the artist draws: it is waiting.
    ended("s1");
    const sentBefore = host.sent.length;
    expect(ended("s1")).toMatchObject({ waiting: true });
    expect(host.sent.length).toBe(sentBefore);
    expect(run(runId).status).toBe("intake");
  });

  it("always messages a turn that handed a pane in with one still owed (per-turn providers)", () => {
    // A per-turn provider used to get the next brief inside sbr_pane_drawn's
    // tool result, draw that pane in the same turn and end it; the progress
    // turn end sent nothing and the run hung.
    const { host, runId } = seedPlanned(["S1-01", "S1-02", "S1-03"]);
    ok("sbr_draw_start", { run_id: runId });
    ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/S1-01.png` }, ARTIST);
    ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-02", path: `${work(runId)}/panes/S1-02.png` }, ARTIST);
    expect(host.sent.filter((m) => m.session_id === "s2").length).toBe(1);
    expect(ended("s2")).toMatchObject({ progress: true, briefed: "S1-03" });
    const msg = host.sent[host.sent.length - 1];
    expect(msg.session_id).toBe("s2");
    expect(msg.text).toContain("Pane 3 of 3: S1-03");
    // A silent turn after that is the image turn: asked to hand it in.
    expect(ended("s2")).toMatchObject({ nudged: true, image_turn: true });
    expect(host.sent[host.sent.length - 1].text).toContain("If you already");
  });

  it("fails the run with the reason when the next brief cannot be sent", () => {
    const { host, runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/S1-01.png` }, ARTIST);
    host.handlers.peckboard_orchestrate_send = () => ({ error: "session s2 is gone" });
    setHandlers(host.handlers);
    expect(ended("s2")).toMatchObject({ failed: true });
    const r = run(runId);
    expect(r.status).toBe("failed");
    expect(r.error).toContain("could not be resumed");
    expect(r.error).toContain("session s2 is gone");
  });
});

// ── sbr_redraw ──────────────────────────────────────────────────────────────

describe("sbr_redraw", () => {
  it("is refused before round 1 and takes only OPEN ledger ids", () => {
    const { runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    expect(err("sbr_redraw", { run_id: runId, ledger_ids: ["SB-F001"] })).toContain("a redraw comes after round 1");
    drawAll(runId, ["S1-01", "S1-02"]);
    const open = seedEntry(runId, { pane: 0, message: "Mara faces right", fix: "Turn Mara to face left" });
    const fixed = seedEntry(runId, { pane: 1, message: "Hatch open", status: "fixed" });
    expect(err("sbr_redraw", { run_id: runId, ledger_ids: [] })).toContain("ledger_ids is required");
    expect(err("sbr_redraw", { run_id: runId, ledger_ids: ["SB-F999"] })).toContain("'SB-F999' is not in run");
    expect(err("sbr_redraw", { run_id: runId, ledger_ids: [fixed] })).toContain(`'${fixed}' is fixed, not open`);
    expect(err("sbr_redraw", { run_id: runId, ledger_ids: [open] }, ARTIST)).toContain("is the artist of run");
  });

  it("briefs the artist and records ONE change when every listed pane is redrawn", () => {
    const { host, runId } = seedPlanned(["S1-01", "S1-02", "S1-03"]);
    ok("sbr_draw_start", { run_id: runId });
    drawAll(runId, ["S1-01", "S1-02", "S1-03"]);
    const a = seedEntry(runId, { pane: 2, message: "Mara faces right", fix: "Mara faces left" });
    const b = seedEntry(runId, { pane: 1, message: "Mara faces right here too", fix: "Mara faces left" });
    const other = seedEntry(runId, { pane: 0, message: "Hatch open" });
    const r = ok("sbr_redraw", { run_id: runId, ledger_ids: [a, b] });
    expect(r.redraw).toEqual(["S1-03", "S1-02"]);
    expect(r.ledger_ids).toEqual([a, b]);
    const brief = host.sent[host.sent.length - 1];
    expect(brief.session_id).toBe("s2");
    expect(brief.text).toContain("Mara faces left");
    expect(err("sbr_redraw", { run_id: runId, ledger_ids: [other] })).toContain("a redraw is already under way");
    expect(err("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/S1-01.png` }, ARTIST)).toContain(
      "is not part of the redraw",
    );

    // An image that is not new is refused, naming what it is.
    expect(err("sbr_pane_drawn", { run_id: runId, pane_id: "S1-02", path: `${work(runId)}/panes/S1-02.png` }, ARTIST)).toContain(
      "pane S1-02's previous image",
    );
    host.files[`${work(runId)}/panes/S1-02.jpg`] = host.files[`${work(runId)}/panes/S1-01.png`];
    expect(err("sbr_pane_drawn", { run_id: runId, pane_id: "S1-02", path: `${work(runId)}/panes/S1-02.jpg` }, ARTIST)).toContain(
      "pane S1-01's current image",
    );
    host.files[`${work(runId)}/panes/S1-02.png`] = png("S1-02 redrawn");
    host.files[`${work(runId)}/panes/S1-03.png`] = png("S1-03 redrawn");
    const sentBefore = host.sent.length;
    const one = ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-02", path: `${work(runId)}/panes/S1-02.png` }, ARTIST);
    expect(one.redraw_left).toEqual(["S1-03"]);
    // No per-pane brief during a redraw.
    expect(host.sent.length).toBe(sentBefore);
    expect(listChanges(run(runId)).length).toBe(0);
    // The turn that handed one in is followed by "hand in the next".
    expect(ended("s2")).toMatchObject({ continued: true });
    expect(host.sent[host.sent.length - 1].text).toContain("S1-03");

    const two = ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-03", path: `${work(runId)}/panes/S1-03.png` }, ARTIST);
    expect(two).toMatchObject({ redraw_left: [], sb_rev: 2 });
    const after = run(runId);
    expect(after.sb_rev).toBe(2);
    const changes = listChanges(after);
    expect(changes.length).toBe(1);
    expect(changes[0]).toMatchObject({ panes: [1, 2], sb_rev: 2, submitted_by: "session:s2", ledger_ids: [a, b] });
    expect(changes[0].summary).toContain("Mara faces left");
    const change = review(runId, two.review_id);
    expect(change).toMatchObject({ kind: "change", status: "batching" });
    expect(getPanes(runId, 2).map((p) => p.label)).toEqual(["S1-01", "S1-02", "S1-03"]);
    // Nothing is owed any more: the artist's turn ends are left alone.
    expect(ended("s2")).toMatchObject({ idle: true });
    expect(page("/run", `id=${runId}`).drawing.redraw).toBeNull();
  });

  it("a refused redraw hand-in changes nothing and can be retried", () => {
    const { host, runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    drawAll(runId, ["S1-01", "S1-02"]);
    ok("sbr_redraw", { run_id: runId, ledger_ids: [seedEntry(runId, { pane: 1, message: "Mara faces right", fix: "Mara faces left" })] });
    host.files[`${work(runId)}/panes/S1-02.png`] = png("S1-02 redrawn");
    const full = getRun(runId)!;
    full.change_ids = Array.from({ length: LIMITS.changes }, (_, i) => `ch-x${i}`);
    putRun(full);
    expect(err("sbr_pane_drawn", { run_id: runId, pane_id: "S1-02", path: `${work(runId)}/panes/S1-02.png` }, ARTIST)).toContain(
      "the redraw cannot be recorded",
    );
    // No new revision, and the redraw is still owed.
    expect(run(runId).sb_rev).toBe(1);
    expect(getDrawing(runId)!.redraw).not.toBeNull();
    const room = getRun(runId)!;
    room.change_ids = [];
    putRun(room);
    const out = ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-02", path: `${work(runId)}/panes/S1-02.png` }, ARTIST);
    expect(out).toMatchObject({ redraw_left: [], sb_rev: 2 });
    expect(getDrawing(runId)!.redraw).toBeNull();
  });

  it("holds the final review while a redraw is owed", () => {
    const { runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    drawAll(runId, ["S1-01", "S1-02"]);
    const id = seedEntry(runId, { pane: 1, message: "Mara faces right", fix: "Mara faces left" });
    ok("sbr_redraw", { run_id: runId, ledger_ids: [id] });
    const round1 = reviews(runId)[0];
    putReview({ ...round1, status: "done" });
    tick(getRun(runId)!);
    expect(reviews(runId).some((r) => r.kind === "final")).toBe(false);
    // Control: with nothing owed (and the entry settled) the same state starts the final review.
    const doc = getDrawing(runId)!;
    doc.redraw = null;
    putDrawing(doc);
    const ledger = getLedger(runId);
    ledger.entries[id].status = "fixed";
    putLedger(ledger);
    tick(getRun(runId)!);
    expect(reviews(runId).some((r) => r.kind === "final")).toBe(true);
  });
});

describe("sbr_shot_plan_set after the environment", () => {
  it("is refused once the environment is committed", () => {
    const { runId } = seedPlanned();
    expect(err("sbr_shot_plan_set", { run_id: runId, panes: [row("S1-01", 0, 10)] })).toContain(
      "commit a fresh plan only before the environment",
    );
    expect(run(runId).shot_plan_rev).toBe(1);
  });
});

describe("environment pane indexes in write mode", () => {
  it("are bounded by the shot plan before any pane is drawn", () => {
    const host = writeHost();
    const runId = startWrite(host);
    host.texts[`${work(runId)}/manuscript.md`] = TEXT;
    ok("sbr_manuscript_set", { run_id: runId, path: `${work(runId)}/manuscript.md`, chars: TEXT.length });
    ok("sbr_shot_plan_set", { run_id: runId, panes: [row("S1-01", 0, 10), row("S1-02", 10, 20), row("S1-03", 20, 30)] });
    const BUILDER = { sessionId: "s9" };
    ok("sbr_env_get", { run_id: runId }, BUILDER);
    const cam = { x: 1, y: 1, z: 1.6, yawDeg: 0, pitchDeg: 0, fovDeg: 50, aspect: 1.78 };
    ok("sbr_env_upsert", { cameras: { "2": cam } }, BUILDER);
    expect(err("sbr_env_upsert", { cameras: { "7": cam } }, BUILDER)).toMatch(/7|pane/);
  });
});

// ── Cancel ──────────────────────────────────────────────────────────────────

describe("cancel", () => {
  it("stops the artist with the orchestrator", () => {
    const { host, runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    ok("sbr_cancel", { id: runId }, USER);
    expect(host.terminated).toEqual(expect.arrayContaining(["s1", "s2"]));
    expect(call("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: "x" }, ARTIST).error).toContain("cancelled");
  });
});

// ── Real-run fixes: converter, panes folder, on-model, env plan, briefs ─────

describe("the converter and the panes folder", () => {
  it("the orchestrator makes the panes folder and probes the converter during ingest", () => {
    const host = writeHost();
    const runId = startWrite(host);
    const prompt = host.sessions[0].input.system_prompt as string;
    expect(prompt).toContain(`mkdir -p ${work(runId)}/panes`);
    // One command per tool inside a loop: `command -v a b c` exits 127 in dash
    // at the first miss, so the old probe found nothing on Debian's /bin/sh.
    expect(prompt).toContain(`sh -c 'for t in magick convert ffmpeg; do command -v "$t"; done; true'`);
    expect(prompt).not.toContain("command -v magick convert ffmpeg");
    expect(prompt).toContain("the FIRST line's last path part");
    expect(prompt).toContain("sbr_draw_start({ run_id, converter })");
  });

  it("sbr_draw_start stores the converter and the artist uses ONLY it, with no fallback list", () => {
    const { host, runId } = seedPlanned();
    expect(err("sbr_draw_start", { run_id: runId, converter: "gm" })).toContain("converter");
    ok("sbr_draw_start", { run_id: runId, converter: "ffmpeg" });
    expect(run(runId).converter).toBe("ffmpeg");
    const system = host.sessions[1].input.system_prompt as string;
    const brief = host.sent[host.sent.length - 1].text;
    for (const text of [system, brief]) {
      expect(text).toContain("ffmpeg -y -loglevel error -i <image> -vf \"scale='min(1600,iw)':-2\" -q:v 3");
      // The probe ruled the others out: naming them sends the artist to
      // commands this machine does not have.
      expect(text).not.toContain("magick <image>");
      expect(text).not.toContain("convert <image>");
      expect(text).not.toContain("If that converter is missing");
      expect(text).toContain("That is the converter this machine has");
      expect(text).toContain("panes/ already exists: never mkdir");
    }
    // The nudge and the continue message name only it too.
    expect(ended("s2")).toMatchObject({ nudged: true });
    const nudge = host.sent[host.sent.length - 1].text;
    expect(nudge).toContain("run_command `ffmpeg");
    expect(nudge).not.toContain("magick <image>");
  });

  it("without a converter the order is magick, convert, ffmpeg", () => {
    const { host, runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    expect(run(runId).converter).toBeNull();
    const brief = host.sent[host.sent.length - 1].text;
    expect(brief).toContain("run_command `magick <image>");
    expect(brief.indexOf("convert <image>")).toBeLessThan(brief.indexOf("ffmpeg -y"));
  });
});
describe("room and camera from the environment model", () => {
  it("fill the shot plan the page reads and the artist's brief when the rows leave them null", () => {
    const { host, runId } = seedPlanned();
    putEnv({
      ...emptyEnv(runId, 1, new Date().toISOString()),
      committed: true,
      rooms: [
        { id: "LOCK", name: "Airlock", x: 0, y: 0, w: 4, h: 4, level: 0 },
        { id: "HALL", name: "Corridor", x: 4, y: 0, w: 6, h: 4, level: 0 },
      ],
      characters: [{ id: "mara", name: "Mara", heightM: 1.7, colour: "#ff8fb1" }],
      // Pane 0 has a camera in the airlock; pane 1 only Mara, in the corridor.
      positions: { "0": { mara: { x: 1, y: 2, facingDeg: 90 } }, "1": { mara: { x: 6, y: 1, facingDeg: 0 } } },
      cameras: { "0": { x: 0.5, y: 0.5, z: 1.6, yawDeg: 0, pitchDeg: 0, fovDeg: 50, aspect: 1.78 } },
    });
    const plan = page("/run", `id=${runId}`).shot_plan;
    expect(plan.map((p: any) => [p.id, p.room_id, p.camera_id])).toEqual([
      ["S1-01", "LOCK", "cam 0"],
      ["S1-02", "HALL", null],
    ]);
    ok("sbr_draw_start", { run_id: runId });
    expect(host.sent[host.sent.length - 1].text).toContain("- Shot: MS · room LOCK · camera cam 0");
  });
});

describe("the artist's style rules and on-model references", () => {
  it("omits speech and captions only; in-world text may be drawn", () => {
    const { host, runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    const system = host.sessions[1].input.system_prompt as string;
    expect(system).toContain("No speech balloons, captions");
    expect(system).toContain("DO draw the\n  in-world text");
    expect(system).toContain("spelled exactly as the brief gives it");
    expect(system).toContain("the run is paused for the owner");
  });

  it("names each cast member's first drawn pane and reference sheet", () => {
    const host = writeHost();
    const runId = startWrite(host, { references: ["refs/mara-sheet.png"] });
    host.texts[`${work(runId)}/manuscript.md`] = TEXT;
    ok("sbr_manuscript_set", { run_id: runId, path: `${work(runId)}/manuscript.md`, chars: TEXT.length });
    const ids = ["S1-01", "S1-02", "S1-03"];
    ok("sbr_shot_plan_set", {
      run_id: runId,
      panes: [row(ids[0], 0, 10, { cast: [] }), row(ids[1], 10, 20), row(ids[2], 20, 30)],
    });
    const r = getRun(runId)!;
    r.env_rev = 1;
    putRun(r);
    commitLooks(runId);
    for (const id of ids) host.files[`${work(runId)}/panes/${id}.png`] = png(id);
    ok("sbr_draw_start", { run_id: runId });
    // Pane 1 shows nobody; pane 2 shows Mara first: only her sheet.
    ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-01", path: `${work(runId)}/panes/S1-01.png` }, ARTIST);
    ended("s2");
    const second = host.sent[host.sent.length - 1].text;
    expect(second).toContain("- On model");
    expect(second).toContain("mara: sheet refs/mara-sheet.png");
    expect(second).not.toContain("first drawn in");
    ok("sbr_pane_drawn", { run_id: runId, pane_id: "S1-02", path: `${work(runId)}/panes/S1-02.png` }, ARTIST);
    ended("s2");
    const third = host.sent[host.sent.length - 1].text;
    expect(third).toContain(`mara: sheet refs/mara-sheet.png, first drawn in S1-02 (${work(runId)}/panes/S1-02.png)`);
  });
});

describe("the environment builder in write mode", () => {
  it("gets the shot plan as its pane list before anything is drawn, and geometry covers it", () => {
    const { runId } = seedPlanned(["S1-01", "S1-02"]);
    const got = ok("sbr_env_get", { run_id: runId }, { sessionId: "env-1" });
    expect(got.role).toBe("environment_builder");
    expect(got.panes).toEqual([
      expect.objectContaining({ pane: 0, index: 0, id: "S1-01", label: "S1-01", beat: "Beat of S1-01", shot: "MS", cast: ["mara"], props: [], room_id: null, camera_id: null }),
      expect.objectContaining({ pane: 1, index: 1, id: "S1-02" }),
    ]);
    expect(got.next).toContain("the shot plan's rows");
    // The committed revision's checks see both planned panes (pane 1 has no
    // camera or positions yet, so the model says it is missing).
    expect(JSON.stringify(got.checks.missing)).toContain("1");
  });
});

describe("reviewer briefs in write mode", () => {
  it("give dialogue the shot-plan rows and say a missing balloon is not a finding", () => {
    const { runId } = seedPlanned();
    ok("sbr_draw_start", { run_id: runId });
    drawAll(runId, ["S1-01", "S1-02"]);
    const reviewId = reviews(runId)[0].id;
    const dlg = ok("sbr_brief", { review_id: reviewId, role: "dialogue" }, { sessionId: "rev-dialogue-1" });
    expect(dlg.panes[0].shot_plan).toEqual({ beat: "Beat of S1-01", action: "Action of S1-01", dialogue: [{ speaker: "ILO", line: "Seal it." }] });
    expect(dlg.instructions).toContain("a missing speech balloon or caption is NOT a finding");
    expect(dlg.instructions).toContain("against those rows and the manuscript");
    const ana = ok("sbr_brief", { review_id: reviewId, role: "anatomy" }, { sessionId: "rev-anatomy-1" });
    expect(ana.panes[0].shot_plan).toBeUndefined();
    expect(ana.instructions).toContain("NOT a finding");
    expect(ana.instructions).not.toContain("against those rows");
  });
});
