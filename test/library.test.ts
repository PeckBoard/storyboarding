// Reference export / import (library.ts): sbr_export keeps the library and
// answers with the file to write; sbr_start inherit seeds the cast, the
// heights, each character's final look at pane 0 and the environment draft;
// a library file written by the orchestrator loads the same way; bad JSON and
// an unknown name are refused; the page's export route and the New run
// form's library options.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { getLooks } from "../src/looks";
import { parseLibrary } from "../src/library";
import { getEnv, getPanes, getRun, putEnv, putPanes, putRun } from "../src/store";
import { emptyEnv } from "../src/types";
import { runHost, setHandlers } from "./fakeHost";
import { USER, err, ok, paneFiles, setPanes } from "./seed";

const EB = { sessionId: "eb-1" };
const API = "/api/plugin-ui/storyboarding";

type Host = ReturnType<typeof runHost>;

function start(host: Host, extra: Record<string, unknown> = {}): any {
  return ok(
    "sbr_start",
    {
      folder_id: "f1",
      title: "Chapter 4 — Airlock",
      manuscript: "manuscript/ch4.md",
      storyboard_source: "boards/ch4",
      references: ["refs/mara-sheet.png", "refs/style-notes.md"],
      settings: { roles: ["character"], batchWindowSec: 60, roundCap: 3 },
      ...extra,
    },
    USER,
  );
}

/// A finished-enough chapter: panes, a committed environment with set states
/// and a moved item, and a committed two-state look timeline.
function chapterOne(): { host: Host; runId: string } {
  const host = runHost({}, paneFiles());
  setHandlers(host.handlers);
  const runId = start(host).run.id as string;
  setPanes({ host, runId, labels: ["S4-01", "S4-02", "S4-03", "S4-04", "S4-05"] });
  const r = getRun(runId)!;
  r.env_rev = 1;
  putRun(r);
  putEnv({
    ...emptyEnv(runId, 1, new Date().toISOString()),
    committed: true,
    rooms: [{ id: "A", name: "Airlock", x: 0, y: 0, w: 6, h: 4, level: 0 }],
    walls: [{ id: "W-1", x1: 0, y1: 0, x2: 6, y2: 0, height: 2.6 }],
    items: [
      {
        id: "HV-1",
        name: "Valve",
        room: "A",
        x: 1,
        y: 1,
        w: 0.3,
        d: 0.3,
        h: 0.3,
        rotationDeg: 0,
        source: "ms",
        provisional: false,
        positionsByPane: { "3": { x: 2, y: 2 } },
      },
    ],
    characters: [{ id: "mara", name: "Mara", heightM: 1.68, colour: "#ff8fb1" }],
    positions: { "0": { mara: { x: 1, y: 2, facingDeg: 0 } } },
    setStates: [{ id: "hatch", label: "Hatch", valuesByPane: { "0": "open", "4": "closed" }, motivatedBy: null }],
  });
  ok("sbr_env_get", { run_id: runId }, EB);
  ok("sbr_look_upsert", { run_id: runId, character: "mara", state: { from_pane: 0, clothing: "suit, sealed" } }, EB);
  ok(
    "sbr_look_upsert",
    { run_id: runId, character: "mara", state: { from_pane: 3, clothing: "suit, sleeve torn", cite: "chars 10-40" } },
    EB,
  );
  ok("sbr_look_commit", { run_id: runId }, EB);
  return { host, runId };
}

function inheritOk(host: Host, name: string): string {
  return start(host, { title: "Chapter 5", inherit: name }).run.id as string;
}

describe("sbr_export → sbr_start inherit", () => {
  it("round-trips the cast, the final look at pane 0, the environment draft and the references", () => {
    const { host, runId } = chapterOne();
    const out = ok("sbr_export", { run_id: runId, name: "book-1" });
    expect(out.path).toBe(".storyboards/library/book-1/library.json");
    const lib = JSON.parse(out.json);
    expect(lib.cast).toEqual([{ id: "mara", name: "Mara", heightM: 1.68, colour: "#ff8fb1", build_notes: "" }]);
    expect(lib.looks.mara.final.clothing).toBe("suit, sleeve torn");
    expect(lib.looks.mara.timeline).toHaveLength(2);
    expect(lib.canonical_panes.mara).toEqual([
      { from_pane: 0, pane: "S4-01", path: "boards/ch4/S4-01.png" },
    ]);
    expect(lib.reference_sheets).toEqual(["refs/mara-sheet.png"]);
    expect(lib.style.references).toEqual(["refs/style-notes.md"]);
    expect(lib.environment.set_states).toEqual([{ id: "hatch", label: "Hatch", valuesByPane: { "0": "closed" } }]);
    expect(lib.environment.items[0]).toMatchObject({ id: "HV-1", x: 2, y: 2 });

    const next = inheritOk(host, "book-1");
    const run = getRun(next)!;
    expect(run.inherited_from).toBe("book-1");
    expect(run.references).toEqual(["refs/mara-sheet.png", "refs/style-notes.md"]);
    const env = getEnv(next, 1)!;
    expect(env.committed).toBe(false);
    expect(run.env_rev).toBe(0);
    expect(env.rooms.map((r) => r.id)).toEqual(["A"]);
    expect(env.characters).toEqual([{ id: "mara", name: "Mara", heightM: 1.68, colour: "#ff8fb1" }]);
    expect(env.setStates[0].valuesByPane).toEqual({ "0": "closed" });
    expect(env.positions).toEqual({});
    const looks = getLooks(next)!;
    expect(looks.rev).toBe(0);
    expect(looks.draft.mara).toEqual([
      expect.objectContaining({ from_pane: 0, clothing: "suit, sleeve torn", cite: "inherited from book-1" }),
    ]);
    // The orchestrator is told it inherited.
    expect(host.sessions[host.sessions.length - 1].input.system_prompt).toContain('inherited library "book-1"');
  });

  it("loads a library file the orchestrator wrote (nothing kept in the store)", () => {
    const { runId } = chapterOne();
    const json = ok("sbr_export", { run_id: runId, name: "book-2" }).json;
    const fresh = runHost({}, paneFiles(), { ".storyboards/library/book-2/library.json": json });
    setHandlers(fresh.handlers);
    const next = inheritOk(fresh, "book-2");
    expect(getEnv(next, 1)!.characters[0].heightM).toBe(1.68);
  });

  it("refuses an export name that is not a plain id, and a non-orchestrator caller", () => {
    const { runId } = chapterOne();
    expect(err("sbr_export", { run_id: runId, name: "../x" })).toContain("letters, digits");
    expect(err("sbr_export", { run_id: runId, name: "ok" }, EB)).toContain("that is for: orchestrator");
  });
});

describe("inherit refusals", () => {
  it("refuses a library name that does not exist", () => {
    const host = runHost({}, paneFiles());
    setHandlers(host.handlers);
    const e = err(
      "sbr_start",
      {
        folder_id: "f1",
        title: "Chapter 5",
        manuscript: "manuscript/ch4.md",
        storyboard_source: "boards/ch4",
        inherit: "nope",
      },
      USER,
    );
    expect(e).toContain("library 'nope' does not exist");
    expect(host.sessions).toHaveLength(0);
  });

  it("refuses bad library JSON, strictly and by path", () => {
    const { runId } = chapterOne();
    const good = JSON.parse(ok("sbr_export", { run_id: runId, name: "book-3" }).json);
    const cases: [string, string][] = [
      ["{not json", "is not valid JSON"],
      [JSON.stringify({ ...good, format: "other" }), "format must be"],
      [JSON.stringify({ ...good, extra: 1 }), "unknown field"],
      [JSON.stringify({ ...good, looks: { ilo: good.looks.mara } }), "not in cast"],
      [JSON.stringify({ ...good, cast: [{ ...good.cast[0], heightM: 9 }] }), "heightM"],
      [JSON.stringify({ ...good, environment: { ...good.environment, rooms: [{ id: "A" }] } }), "environment"],
      [JSON.stringify({ ...good, references: ["/etc/passwd"] }), "references[0]"],
    ];
    for (const [text, want] of cases) {
      const host = runHost({}, paneFiles(), { ".storyboards/library/bad/library.json": text.replace('"book-3"', '"bad"') });
      setHandlers(host.handlers);
      const e = err(
        "sbr_start",
        { folder_id: "f1", title: "Ch 5", manuscript: "manuscript/ch4.md", storyboard_source: "boards/ch4", inherit: "bad" },
        USER,
      );
      expect(e, text.slice(0, 60)).toContain(want);
    }
    expect(() => parseLibrary(good)).not.toThrow();
  });
});

describe("the page", () => {
  it("POST export keeps the library and GET files offers it to New run", () => {
    const { runId } = chapterOne();
    const post = JSON.parse(
      dispatch("http.request.authed", {
        method: "POST",
        path: `${API}/export`,
        body: JSON.stringify({ id: runId, name: "page-lib" }),
        user: { id: "u1" },
      }),
    );
    const body = JSON.parse(post.payload.body);
    expect(post.payload.status).toBe(200);
    expect(body.path).toBe(".storyboards/library/page-lib/library.json");
    const files = JSON.parse(
      dispatch("http.request.authed", {
        method: "GET",
        path: `${API}/files`,
        query: "folder=f1",
        headers: { "x-peckboard-folder-id": "f1" },
      }),
    );
    const listed = JSON.parse(files.payload.body);
    expect(listed.library_options).toEqual([{ name: "page-lib", path: ".storyboards/library/page-lib/library.json", kept: true }]);
  });
});

describe("the current drawings as files (sbr_files)", () => {
  it("names each pane's file on a closed run, and its script copies exactly those into a new folder", () => {
    const { host, runId } = chapterOne();
    // Pane 1 got an accepted fix; the first drawing and a rejected try stay on disk.
    const first = getPanes(runId, 1);
    const fix = `.storyboards/${runId}/fixes/it's-1.png`;
    host.files[fix] = host.files[first[3].image_path!];
    putPanes(runId, 2, first.map((p, i) => (i === 1 ? { ...p, image: first[3].image, image_path: fix } : p)));
    putRun({ ...getRun(runId)!, sb_rev: 2, status: "closed", session_id: "orch-1" });
    const before = JSON.stringify(host.docs);

    // Anybody may read the list; only the run's own sessions get a script.
    const seen = ok("sbr_files", { run_id: runId }, { sessionId: "some-chat" });
    expect(seen).toMatchObject({ sb_rev: 2, panes: 5, files: { "S4-01": first[0].image_path, "S4-02": fix } });
    expect(seen.script).toBeUndefined();
    expect(ok("sbr_files", { run_id: runId, sb_rev: 1 }, { sessionId: "some-chat" })).toMatchObject({ files: { "S4-02": first[1].image_path }, note: expect.stringContaining("r2") });
    expect(err("sbr_files", { run_id: runId, sb_rev: 3 }, { sessionId: "some-chat" })).toContain("sb_rev");
    const got = ok("sbr_files", { run_id: runId }, { sessionId: "orch-1" });
    expect(got.script).toBe(`.storyboards/${runId}/final-r2.sh`);
    expect(JSON.stringify(host.docs)).toBe(before);

    const dir = mkdtempSync(join(process.cwd(), "tmp-files-"));
    try {
      for (const p of Object.values(got.files) as string[]) {
        mkdirSync(dirname(join(dir, p)), { recursive: true });
        writeFileSync(join(dir, p), Buffer.from(host.files[p], "base64"));
      }
      writeFileSync(join(dir, "rejected.png"), "x");
      mkdirSync(join(dir, `.storyboards/${runId}`), { recursive: true });
      writeFileSync(join(dir, got.script), host.texts[got.script]);
      const run = () => spawnSync("sh", [got.script], { cwd: dir, encoding: "utf8" });
      const out = join(dir, `.storyboards/${runId}/final-r2`);
      expect(run()).toMatchObject({ status: 0, stdout: expect.stringContaining("5 of 5 copied") });
      expect(readdirSync(out).sort()).toEqual(["S4-01.png", "S4-02.png", "S4-03.png", "S4-04.png", "S4-05.png"]);
      expect(readFileSync(join(out, "S4-02.png")).equals(Buffer.from(host.files[fix], "base64"))).toBe(true);
      expect(existsSync(join(dir, fix))).toBe(true);
      // A folder that exists is never written into.
      expect(run()).toMatchObject({ status: 1, stdout: expect.stringContaining("exists already") });
      // A file that is not what the run holds is named, not copied.
      rmSync(out, { recursive: true });
      writeFileSync(join(dir, first[0].image_path!), "something else altogether, of another size than the image had".repeat(9));
      const bad = run();
      expect(bad).toMatchObject({ status: 1, stdout: expect.stringContaining("NOT COPIED S4-01.png") });
      expect(bad.stdout).toContain("4 of 5 copied");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
