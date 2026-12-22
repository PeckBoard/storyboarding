import { beforeEach, describe, expect, it, vi } from "vitest";
import { runHost, setHandlers } from "./fakeHost";
import { dispatch } from "../src/lib";
import { API } from "../src/http";
import { DEFAULT_BATCH_WINDOW_SEC, DEFAULT_ROUND_CAP, LIMITS, REVIEWER_ROLES } from "../src/types";
import { capsOf } from "../src/prompt";

let host: ReturnType<typeof runHost>;
beforeEach(() => {
  host = runHost();
  setHandlers(host.handlers);
});

/// Call a tool the way core does and return its result value.
function call(tool: string, args: any, context: any = { sessionId: "caller" }): any {
  const v = JSON.parse(dispatch("mcp.tool.invoke", { tool, arguments: args, context }));
  expect(v.verdict).toBe("allow");
  return v.payload;
}

function err(tool: string, args: any, context?: any): string {
  const r = call(tool, args, context);
  expect(r.error, `expected an error, got ${JSON.stringify(r).slice(0, 200)}`).toBeTypeOf("string");
  return r.error;
}

const GOOD = {
  folder_id: "f1",
  title: "Chapter 4 — Airlock",
  manuscript: "manuscript/ch4.md",
  storyboard_source: "boards/ch4",
};

describe("sbr_start", () => {
  it("creates the run, its orchestrator session and the session index", () => {
    const r = call("sbr_start", { ...GOOD, references: ["refs/mara.png", "refs/mara.png"] });
    expect(r.run.status).toBe("intake");
    expect(r.run.phase).toBe("intake");
    expect(r.run.id).toMatch(/^sb/);
    expect(r.run.folder_id).toBe("f1");
    expect(r.run.title).toBe("Chapter 4 — Airlock");
    expect(r.run.manuscript).toBe("manuscript/ch4.md");
    expect(r.run.storyboard_source).toBe("boards/ch4");
    expect(r.run.references).toEqual(["refs/mara.png"]); // deduplicated
    expect(r.run.sb_rev).toBe(0);
    expect(r.run.env_rev).toBe(0);
    expect(r.run.pane_count).toBe(0);
    expect(r.run.live).toBe(true);
    expect(r.run.started_by).toBe("session:caller");
    expect(r.run.session_id).toBe("s1");

    // Defaults: every reviewer role, the plan's window and cap, the strongest
    // Claude model, never Fable.
    expect(r.run.model).toBe("claude:claude-opus-5");
    expect(r.run.settings.roles).toEqual([...REVIEWER_ROLES]);
    expect(r.run.settings.batchWindowSec).toBe(DEFAULT_BATCH_WINDOW_SEC);
    expect(r.run.settings.roundCap).toBe(DEFAULT_ROUND_CAP);
    expect(Object.keys(r.run.settings.models).sort()).toEqual([...REVIEWER_ROLES].sort());
    expect(r.run.settings.models.anatomy).toBe("claude:claude-opus-5");

    // The orchestrator session: right folder, right model, the flow prompt.
    expect(host.sessions.length).toBe(1);
    expect(host.sessions[0].input.folder_id).toBe("f1");
    expect(host.sessions[0].input.model).toBe("claude:claude-opus-5");
    expect(host.sessions[0].input.name).toContain("Chapter 4");
    expect(host.sessions[0].input.system_prompt).toContain("You are the ORCHESTRATOR session");
    expect(host.sessions[0].input.system_prompt).toContain("sbr_set_panes");
    expect(host.sessions[0].input.system_prompt).toContain("manuscript/ch4.md");
    expect(host.sent).toEqual([{ session_id: "s1", text: expect.stringContaining(r.run.id) }]);
    expect(host.docs[`session_index/s1`]).toEqual({
      run_id: r.run.id,
      review_id: null,
      role: "orchestrator",
    });

    // Activity: the start and the session.
    const acts: any = host.docs[`activity/${r.run.id}`];
    expect(acts.items.map((a: any) => a.text)).toEqual([
      "Orchestrator session started",
      expect.stringContaining("Run started: Chapter 4 — Airlock · 11 reviewer roles"),
    ]);
  });

  it("takes roles, per-role models, the batch window and the round cap", () => {
    const r = call("sbr_start", {
      ...GOOD,
      model: "claude:claude-opus-5",
      settings: {
        roles: ["inventory", "dialogue"],
        models: { dialogue: "claude:claude-sonnet-5-5" },
        batchWindowSec: 30,
        roundCap: 1,
      },
    });
    // Enabled roles keep the plan's order, whatever order they arrived in.
    expect(r.run.settings.roles).toEqual(["dialogue", "inventory"]);
    expect(r.run.settings.models).toEqual({
      dialogue: "claude:claude-sonnet-5-5",
      inventory: "claude:claude-opus-5",
    });
    expect(r.run.settings.batchWindowSec).toBe(30);
    expect(r.run.settings.roundCap).toBe(1);
  });

  describe("validation", () => {
    it("names a missing or unknown folder", () => {
      expect(err("sbr_start", { ...GOOD, folder_id: undefined })).toBe("folder_id is required");
      expect(err("sbr_start", { ...GOOD, folder_id: "nope" })).toContain("folders: f1 (book)");
    });

    it("names a missing or oversized title", () => {
      expect(err("sbr_start", { ...GOOD, title: undefined })).toBe("title is required");
      expect(err("sbr_start", { ...GOOD, title: "  " })).toBe("title must not be empty");
      expect(err("sbr_start", { ...GOOD, title: 7 })).toBe("title must be a string");
      expect(err("sbr_start", { ...GOOD, title: "t".repeat(LIMITS.title + 1) })).toBe(
        `title is ${LIMITS.title + 1} characters, over the limit of ${LIMITS.title}`,
      );
    });

    it("refuses paths that leave the folder", () => {
      expect(err("sbr_start", { ...GOOD, manuscript: "/etc/passwd" })).toContain("must be relative to the run's folder");
      expect(err("sbr_start", { ...GOOD, manuscript: "C:\\boards" })).toContain("not an absolute path");
      expect(err("sbr_start", { ...GOOD, manuscript: "../secrets.md" })).toContain("'..' is not allowed");
      expect(err("sbr_start", { ...GOOD, manuscript: "a/../../b.md" })).toContain("'..' is not allowed");
      expect(err("sbr_start", { ...GOOD, storyboard_source: "boards\\ch4" })).toContain("must use '/'");
      expect(err("sbr_start", { ...GOOD, manuscript: "" })).toContain("manuscript is required");
      expect(err("sbr_start", { ...GOOD, references: ["../x"] })).toContain("references[0]");
      expect(err("sbr_start", { ...GOOD, references: "refs" })).toBe("references must be an array of paths");
      expect(err("sbr_start", { ...GOOD, references: new Array(LIMITS.references + 1).fill("a.png") })).toContain(
        `over the limit of ${LIMITS.references}`,
      );
    });

    it("normalises './' and a trailing slash", () => {
      const r = call("sbr_start", { ...GOOD, storyboard_source: "./boards/ch4/" });
      expect(r.run.storyboard_source).toBe("boards/ch4");
    });

    it("names an unknown argument", () => {
      expect(err("sbr_start", { ...GOOD, folder: "f1" })).toContain("unknown field folder");
      expect(err("sbr_start", { ...GOOD, settings: { nope: 1 } })).toContain("unknown field settings.nope");
    });

    it("refuses a model that is not available, and Fable", () => {
      expect(err("sbr_start", { ...GOOD, model: "claude:nope" })).toContain(
        "model: model 'claude:nope' is not available; available: claude:claude-opus-5",
      );
      expect(err("sbr_start", { ...GOOD, model: "claude:claude-fable-5-2" })).toContain(
        "Fable models are not used by this plugin",
      );
      expect(
        err("sbr_start", { ...GOOD, settings: { models: { dialogue: "claude:claude-fable-5-2" } } }),
      ).toContain("settings.models.dialogue: Fable models are not used");
    });

    it("checks roles and their models", () => {
      expect(err("sbr_start", { ...GOOD, settings: { roles: [] } })).toContain(
        "settings.roles must enable at least one reviewer role",
      );
      expect(err("sbr_start", { ...GOOD, settings: { roles: ["nope"] } })).toContain("settings.roles[0] must be one of");
      expect(err("sbr_start", { ...GOOD, settings: { roles: ["dialogue", "dialogue"] } })).toContain(
        "settings.roles[1] repeats the role 'dialogue'",
      );
      expect(
        err("sbr_start", { ...GOOD, settings: { roles: ["dialogue"], models: { anatomy: "claude:claude-opus-5" } } }),
      ).toContain("settings.models.anatomy names a role that is not enabled; enabled roles: dialogue");
      expect(err("sbr_start", { ...GOOD, settings: { roles: "all" } })).toBe(
        "settings.roles must be an array of role ids",
      );
      expect(err("sbr_start", { ...GOOD, settings: { models: [] } })).toBe(
        "settings.models must be an object of role id → model id",
      );
      expect(err("sbr_start", { ...GOOD, settings: "fast" })).toBe("settings must be an object");
    });

    it("bounds the batch window and the round cap", () => {
      expect(err("sbr_start", { ...GOOD, settings: { batchWindowSec: 1 } })).toBe(
        `settings.batchWindowSec must be a whole number from ${LIMITS.batchWindowSecMin} to ${LIMITS.batchWindowSecMax}`,
      );
      expect(err("sbr_start", { ...GOOD, settings: { batchWindowSec: 60.5 } })).toContain("whole number");
      expect(err("sbr_start", { ...GOOD, settings: { roundCap: 0 } })).toContain("settings.roundCap must be");
      expect(err("sbr_start", { ...GOOD, settings: { roundCap: LIMITS.roundCapMax + 1 } })).toContain(
        "settings.roundCap must be",
      );
    });

    it("refuses arguments that are not an object", () => {
      expect(err("sbr_start", [])).toBe("the arguments must be an object");
    });

    it("fails the run when the session cannot be created", () => {
      setHandlers({
        ...host.handlers,
        peckboard_orchestrate_create_session: () => ({ error: "no provider" }),
      });
      expect(err("sbr_start", GOOD)).toContain("could not create the orchestrator session: no provider");
      const run = call("sbr_list", {}).runs[0];
      expect(run.status).toBe("failed");
      expect(run.error).toContain("no provider");
    });

    it("fails the run when the kickoff cannot be sent", () => {
      setHandlers({ ...host.handlers, peckboard_orchestrate_send: () => ({ error: "session busy" }) });
      expect(err("sbr_start", GOOD)).toContain("created but could not be started: session busy");
      expect(call("sbr_list", {}).runs[0].status).toBe("failed");
    });
  });

  it("is refused to a session that belongs to a run", () => {
    const r = call("sbr_start", GOOD);
    const e = err("sbr_start", GOOD, { sessionId: r.run.session_id });
    expect(e).toContain(`this session is the orchestrator of storyboarding run ${r.run.id} and cannot start runs`);
  });
});

describe("sbr_list", () => {
  it("lists runs newest first with their counts", () => {
    // Distinct creation times: the list is ordered by created_at.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const a = call("sbr_start", { ...GOOD, title: "A" }).run;
    vi.setSystemTime(new Date("2026-12-12T11:00:00.000Z"));
    const b = call("sbr_start", { ...GOOD, title: "B" }).run;
    vi.useRealTimers();
    const r = call("sbr_list", {});
    expect(r.runs.map((x: any) => x.title)).toEqual(["B", "A"]);
    expect(r.total).toBe(2);
    expect(r.cut).toBe(false);
    expect(r.runs[0]).toMatchObject({ id: b.id, status: "intake", phase: "intake", pane_count: 0 });
    expect(r.page_hint).toContain("Storyboards");
    expect(a.id).not.toBe(b.id);
  });

  it("filters by status and honours limit", () => {
    call("sbr_start", GOOD);
    call("sbr_start", GOOD);
    expect(call("sbr_list", { status: "closed" }).runs).toEqual([]);
    expect(call("sbr_list", { status: "intake" }).total).toBe(2);
    const cut = call("sbr_list", { limit: 1 });
    expect(cut.runs.length).toBe(1);
    expect(cut.cut).toBe(true);
    expect(err("sbr_list", { status: "nope" })).toContain("status must be one of intake, reviewing");
    expect(err("sbr_list", { limit: 0 })).toBe("limit must be a whole number from 1 to 100");
    expect(err("sbr_list", { nope: 1 })).toContain("unknown argument nope");
  });

  it("works from a run session (reading is never refused)", () => {
    const r = call("sbr_start", GOOD);
    expect(call("sbr_list", {}, { sessionId: r.run.session_id }).total).toBe(1);
  });
});

describe("sbr_get", () => {
  it("returns the run and its activity", () => {
    const run = call("sbr_start", GOOD).run;
    const r = call("sbr_get", { id: run.id });
    expect(r.run.id).toBe(run.id);
    expect(r.run.settings.roles.length).toBe(11);
    expect(r.activity.map((a: any) => a.status)).toEqual(["info", "info"]);
    expect(r.activity_cut).toBe(false);
  });

  it("names a run that does not exist and says where to find ids", () => {
    expect(err("sbr_get", { id: "nope" })).toBe("run nope not found; call sbr_list for run ids");
    expect(err("sbr_get", {})).toContain("id is required");
  });
});

describe("sbr_cancel", () => {
  it("stops the orchestrator and marks the run cancelled", () => {
    const run = call("sbr_start", GOOD).run;
    const r = call("sbr_cancel", { id: run.id, reason: "wrong chapter" });
    expect(r.run.status).toBe("cancelled");
    expect(r.run.live).toBe(false);
    expect(host.terminated).toEqual(["s1"]);
    const acts: any = host.docs[`activity/${run.id}`];
    expect(acts.items[0].text).toBe("Cancelled by session caller: wrong chapter");
  });

  it("leaves an already cancelled run alone", () => {
    const run = call("sbr_start", GOOD).run;
    call("sbr_cancel", { id: run.id });
    host.terminated.length = 0;
    const again = call("sbr_cancel", { id: run.id });
    expect(again.run.status).toBe("cancelled");
    expect(host.terminated).toEqual([]);
  });

  it("validates its arguments and the caller", () => {
    const run = call("sbr_start", GOOD).run;
    expect(err("sbr_cancel", { id: "nope" })).toContain("run nope not found");
    expect(err("sbr_cancel", { id: run.id, reason: "r".repeat(LIMITS.note + 1) })).toContain(
      `over the limit of ${LIMITS.note}`,
    );
    expect(err("sbr_cancel", { id: run.id, why: "x" })).toContain("unknown argument why");
    expect(err("sbr_cancel", { id: run.id }, { sessionId: run.session_id })).toContain("cannot cancel runs");
  });
});

describe("the page routes share the tool code", () => {
  function authed(method: string, path: string, query = "", body?: any): any {
    const v = JSON.parse(
      dispatch("http.request.authed", {
        method,
        path,
        query,
        body: body === undefined ? "" : JSON.stringify(body),
        user: { id: "u7" },
      }),
    );
    return { status: v.payload.status, json: JSON.parse(v.payload.body) };
  }

  it("POST start records the owner, GET run reads it, POST cancel stops it", () => {
    const started = authed("POST", `${API}/start`, "", GOOD);
    expect(started.status).toBe(200);
    const id = started.json.run.id;
    expect(started.json.run.started_by).toBe("user:u7");

    const got = authed("GET", `${API}/run`, `id=${id}`);
    expect(got.status).toBe(200);
    expect(got.json.run.id).toBe(id);
    expect(got.json.roles.length).toBe(17);
    expect(got.json.phases[0]).toEqual({ id: "ingest", label: "Ingest" });
    expect(got.json.phases[2]).toEqual({ id: "intake", label: "Intake" });
    expect(got.json.phases[4]).toEqual({ id: "drawing", label: "Draw" });
    expect(got.json.activity.length).toBe(2);

    expect(authed("POST", `${API}/cancel`, "", { id })).toEqual({ status: 200, json: { ok: true } });
    expect(authed("GET", `${API}/run`, `id=${id}`).json.run.status).toBe("cancelled");
    expect((host.docs[`activity/${id}`] as any).items[0]).toMatchObject({ text: "Cancelled by the owner" });
  });

  it("a bad start body is 400 with the field named", () => {
    const r = authed("POST", `${API}/start`, "", { ...GOOD, title: "" });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("title must not be empty");
    const bad = authed("POST", `${API}/start`, "", undefined);
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe("folder_id is required");
  });
});

describe("GET image", () => {
  function image(query: string): any {
    const v = JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}/image`, query }));
    return { status: v.payload.status, json: JSON.parse(v.payload.body) };
  }

  it("returns one chunk at a time, so the page can rebuild a data: URL", () => {
    host.docs["img/abc12345"] = { mime: "image/png", width: 4, height: 2, chunks: 2, base64_len: 6 };
    host.docs["img/abc12345:0"] = { data: "aaaa" };
    host.docs["img/abc12345:1"] = { data: "bb" };
    const first = image("sha=abc12345");
    expect(first.status).toBe(200);
    expect(first.json).toEqual({
      sha: "abc12345",
      n: 0,
      chunks: 2,
      mime: "image/png",
      width: 4,
      height: 2,
      base64_len: 6,
      data: "aaaa",
    });
    expect(image("sha=abc12345&n=1").json.data).toBe("bb");
  });

  it("refuses a bad sha, a missing image and a chunk past the end", () => {
    expect(image("sha=").json.error).toBe("sha is required");
    expect(image("sha=../../etc").json.error).toContain("is not an image id");
    expect(image("sha=abc12345").json.error).toBe("image abc12345 is not stored");
    host.docs["img/abc12345"] = { mime: "image/png", width: 1, height: 1, chunks: 1, base64_len: 2 };
    expect(image("sha=abc12345&n=4").json.error).toBe("image abc12345 has 1 chunks; chunk 4 does not exist");
    expect(image("sha=abc12345&n=-1").json.error).toContain("n must be a whole number");
    host.docs["img/abc12345:0"] = { data: "aa" };
    expect(image("sha=abc12345&n=0").json.data).toBe("aa");
  });
});
