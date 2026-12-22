// The component export `handle(hook, payload-string)` over fake host
// functions (`setHostFunctionsForTesting`, installed by ./fakeHost), with the
// host-facing paths of every capability and calls the operator's grant
// refuses (a narrower grant makes the host answer `denied: …`, which the SDK
// throws as a `HostError`).

import { beforeEach, describe, expect, it } from "vitest";
import { runHost, setHandlers } from "./fakeHost";
import { paneFiles, PANE_LABELS } from "./seed";
import { handle } from "../src/index";
import { API } from "../src/http";

type Host = ReturnType<typeof runHost>;
let host: Host;

function denied(cap: string): () => never {
  return () => {
    throw new Error(`denied: capability '${cap}' is not granted`);
  };
}

function http(
  method: string,
  path: string,
  opts: {
    body?: unknown;
    query?: string;
    headers?: Record<string, string>;
  } = {},
) {
  const out = JSON.parse(
    handle(
      "http.request.authed",
      JSON.stringify({
        method,
        path,
        query: opts.query ?? "",
        headers: opts.headers ?? {},
        body: opts.body === undefined ? "" : JSON.stringify(opts.body),
        user: { id: "u1" },
      }),
    ),
  );
  expect(out.verdict).toBe("allow");
  return {
    status: out.payload.status as number,
    json: JSON.parse(out.payload.body),
  };
}

function tool(name: string, args: unknown, context: unknown): any {
  const out = JSON.parse(
    handle(
      "mcp.tool.invoke",
      JSON.stringify({ tool: name, arguments: args, context }),
    ),
  );
  expect(out.verdict).toBe("allow");
  return out.payload;
}

function start(): string {
  const r = http("POST", `${API}/start`, {
    body: {
      folder_id: "f1",
      title: "Chapter 4",
      manuscript: "manuscript/ch4.md",
      storyboard_source: "boards/ch4",
      settings: { roles: ["dialogue"] },
    },
  });
  expect(r.status).toBe(200);
  return r.json.run.id;
}

beforeEach(() => {
  host = runHost({}, paneFiles());
  setHandlers(host.handlers);
});

describe("handle (component export)", () => {
  it("parses the payload string and tolerates a malformed one", () => {
    expect(JSON.parse(handle("card.step.after", "{}"))).toEqual({ verdict: "skip" });
    const v = JSON.parse(handle("mcp.tool.invoke", "not json"));
    expect(v.verdict).toBe("cancel");
    const page = JSON.parse(
      handle(
        "http.request.before",
        JSON.stringify({ method: "GET", path: "/plugin-api/v1/storyboarding" }),
      ),
    );
    expect(page.payload.status).toBe(200);
  });

  it("GET state reads models, the store and the folders (models, store, projects)", () => {
    const r = http("GET", `${API}/state`);
    expect(r.status).toBe(200);
    expect(r.json.folders).toEqual([
      { id: "f1", name: "book", path: "/w/book" },
    ]);
    expect(r.json.models.length).toBe(2);
  });

  it("GET state still answers when `models` is not granted (no model choices)", () => {
    setHandlers({ ...host.handlers, peckboard_list_models: denied("models") });
    const r = http("GET", `${API}/state`);
    expect(r.status).toBe(200);
    expect(r.json.models).toEqual([]);
  });

  it("GET state is a 400 naming the denial when `projects` is not granted", () => {
    setHandlers({
      ...host.handlers,
      peckboard_list_folders: denied("projects"),
    });
    const r = http("GET", `${API}/state`);
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/^denied: capability 'projects'/);
  });

  it("GET files lists the scoped folder live (files-read) and keeps the index (store)", () => {
    const r = http("GET", `${API}/files`, {
      query: "folder=f1",
      headers: { "x-peckboard-folder-id": "f1" },
    });
    expect(r.status).toBe(200);
    expect(r.json.live).toBe(true);
    expect(r.json.files.map((f: any) => f.path)).toContain("manuscript/ch4.md");
    expect(host.docs["files/f1"]).toBeTruthy();
  });

  it("GET files is DENIED without `files-read`: 400, nothing kept", () => {
    setHandlers({
      ...host.handlers,
      peckboard_list_project_files: denied("files-read"),
    });
    const r = http("GET", `${API}/files`, {
      query: "folder=f1",
      headers: { "x-peckboard-folder-id": "f1" },
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/denied/);
    expect(host.docs["files/f1"]).toBeUndefined();
  });

  it("POST start creates and starts the orchestrator (sessions-orchestrate)", () => {
    const id = start();
    expect(host.sessions).toHaveLength(1);
    expect(host.sessions[0].input).toMatchObject({
      folder_id: "f1",
      name: "Storyboard review: Chapter 4",
    });
    expect(host.sent).toHaveLength(1);
    expect(host.sent[0].session_id).toBe("s1");
    expect((host.docs[`runs/${id}`] as any).status).toBe("intake");
  });

  it("POST start without `sessions-orchestrate`: the run is failed with the denial", () => {
    setHandlers({
      ...host.handlers,
      peckboard_orchestrate_create_session: denied("sessions-orchestrate"),
    });
    const id = start();
    const run = host.docs[`runs/${id}`] as any;
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(
      /could not create the orchestrator session: denied/,
    );
  });

  it("sbr_set_panes reads the pane images from the caller's folder (files-read)", () => {
    start();
    const panes = PANE_LABELS.map((l) => ({
      label: l,
      image: `boards/ch4/${l}.png`,
    }));
    const r = tool("sbr_set_panes", { panes }, { sessionId: "s1" });
    expect(r.error).toBeUndefined();
    const run = Object.entries(host.docs).find(([k]) =>
      k.startsWith("runs/"),
    )![1] as any;
    expect(run.pane_count).toBe(PANE_LABELS.length);
    expect(Object.keys(host.docs).some((k) => k.startsWith("img/"))).toBe(true);
  });

  it("sbr_set_panes without `files-read` is a tool error naming the denial", () => {
    start();
    setHandlers({
      ...host.handlers,
      peckboard_read_file_base64: denied("files-read"),
    });
    const r = tool(
      "sbr_set_panes",
      { panes: [{ label: "S4-01", image: "boards/ch4/S4-01.png" }] },
      { sessionId: "s1" },
    );
    expect(r.error).toMatch(/could not be read from the run's folder: denied/);
  });

  it("session.agent.ended nudges an idle orchestrator (sessions-orchestrate)", () => {
    const id = start();
    const before = host.sent.length;
    const v = JSON.parse(
      handle(
        "session.agent.ended",
        JSON.stringify({ session_id: "s1", outcome: "completed" }),
      ),
    );
    expect(v).toEqual({
      verdict: "allow",
      payload: { ok: true, nudged: true },
    });
    expect(host.sent.length).toBe(before + 1);
    expect((host.docs[`runs/${id}`] as any).idle_ends).toBe(1);
  });

  it("session.agent.ended with the send DENIED fails the run instead of throwing", () => {
    const id = start();
    setHandlers({
      ...host.handlers,
      peckboard_orchestrate_send: denied("sessions-orchestrate"),
    });
    const v = JSON.parse(
      handle("session.agent.ended", JSON.stringify({ session_id: "s1" })),
    );
    expect(v.payload).toMatchObject({ ok: true, failed: true });
    expect((host.docs[`runs/${id}`] as any).error).toMatch(
      /could not be resumed: denied/,
    );
  });

  it("POST cancel stops the orchestrator (orchestrate_terminate)", () => {
    const id = start();
    const r = http("POST", `${API}/cancel`, { body: { id } });
    expect(r.status).toBe(200);
    expect(host.terminated).toEqual(["s1"]);
  });
});
