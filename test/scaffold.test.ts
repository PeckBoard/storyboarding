import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { docStore, hostCalls, runHost, setHandlers } from "./fakeHost";
import { dispatch } from "../src/lib";
import { API, PAGE_PATH, UI_ROUTES } from "../src/http";

function body(out: string): { status: number; json: any; text: string } {
  const v = JSON.parse(out);
  expect(v.verdict).toBe("allow");
  const text: string = v.payload.body;
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch (_e) {
    // html body
  }
  return { status: v.payload.status, json, text };
}

// The manifest itself is checked against the code in test/manifest.test.ts.
describe("routes", () => {
  it("derives the authed routes from the handlers", () => {
    expect(UI_ROUTES).toContain(`GET ${API}/state`);
    expect(UI_ROUTES).toContain(`GET ${API}/image`);
  });
});

describe("page and routes", () => {
  beforeEach(() => {
    const host = runHost();
    setHandlers(host.handlers);
  });

  it("serves the page shell with the bundled script", () => {
    const r = body(dispatch("http.request.before", { method: "GET", path: PAGE_PATH }));
    expect(r.status).toBe(200);
    expect(r.text).toContain("<title>Storyboards</title>");
    expect(r.text).toContain("No runs yet");
    // The page's own Content-Security-Policy (core stamps none on
    // /plugin-api/*): only the inlined bundle runs, by its sha256; images
    // only as data: URLs; no fetch, no forms, no <base> (PLAN.md, Page).
    const v = JSON.parse(dispatch("http.request.before", { method: "GET", path: PAGE_PATH }));
    expect(v.payload.headers["content-type"]).toBe("text/html; charset=utf-8");
    const csp: string = v.payload.headers["content-security-policy"];
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src data:");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    // The script hash is the hash of exactly the script the page inlines.
    const script = /<script>([\s\S]*)<\/script>/.exec(r.text)![1];
    const sha = createHash("sha256").update(script, "utf8").digest("base64");
    expect(csp).toContain(`script-src 'sha256-${sha}'`);
    expect(script).not.toContain("</script");
    expect(v.payload.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("404s an unknown public path", () => {
    const r = body(dispatch("http.request.before", { method: "GET", path: "/plugin-api/v1/other" }));
    expect(r.status).toBe(404);
  });

  it("GET state returns no runs plus folders, models, roles and defaults", () => {
    const r = body(dispatch("http.request.authed", { method: "GET", path: `${API}/state`, query: "" }));
    expect(r.status).toBe(200);
    expect(r.json.runs).toEqual([]);
    expect(r.json.folders).toEqual([{ id: "f1", name: "book", path: "/w/book" }]);
    // Fable is never offered.
    expect(r.json.models.map((m: any) => m.id)).toEqual(["claude:claude-opus-5", "claude:claude-sonnet-5-5"]);
    expect(r.json.defaults).toEqual({ model: "claude:claude-opus-5", batchWindowSec: 60, roundCap: 3 });
    // The eleven reviewers plus the orchestrator, the environment builder,
    // the findings reviewer, the write-mode artist and the fix desk.
    expect(r.json.roles.length).toBe(21); // 1.10.0: and the arbiter; 1.16.0: and the scale reviewer; 1.24.0: and objects with its artist
    expect(r.json.roles.filter((x: any) => x.reviewer).length).toBe(14);
    expect(r.json.roles.find((x: any) => x.id === "dialogue")).toMatchObject({ name: "Dialogue", text_only: true });
    expect(r.json.roles.find((x: any) => x.id === "anatomy")).toMatchObject({ text_only: false });
    expect(r.json.phases.map((p: any) => p.id)).toEqual([
      "ingest",
      "shot_plan",
      "intake",
      "environment",
      "drawing",
      "freeze",
      "review",
      "findings",
      "fixes",
      "re_review",
      "close",
    ]);
    expect(hostCalls.map((c) => c.name)).toEqual([
      "peckboard_list_models",
      "peckboard_store_list",
      "peckboard_list_folders",
    ]);
  });

  it("404s an unknown authed route", () => {
    const r = body(dispatch("http.request.authed", { method: "GET", path: `${API}/nope`, query: "" }));
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ error: "not found" });
  });

  it("a host error becomes 400 {error}", () => {
    setHandlers({ peckboard_store_list: () => ({ error: "boom" }) });
    const r = body(dispatch("http.request.authed", { method: "GET", path: `${API}/state`, query: "" }));
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: "boom" });
  });

  it("GET run names a run that does not exist", () => {
    setHandlers(docStore().handlers);
    const r = body(dispatch("http.request.authed", { method: "GET", path: `${API}/run`, query: "id=nope" }));
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("run nope not found");
  });

  it("an unknown tool is refused", () => {
    const v = JSON.parse(dispatch("mcp.tool.invoke", { tool: "nope", arguments: {}, context: {} }));
    expect(v.verdict).toBe("cancel");
    expect(v.reason).toContain("storyboarding does not provide tool 'nope'");
  });

  it("a malformed invoke payload is refused", () => {
    const v = JSON.parse(dispatch("mcp.tool.invoke", "not an object"));
    expect(v.verdict).toBe("cancel");
  });

  it("an unknown hook is skipped", () => {
    expect(JSON.parse(dispatch("card.step.after", {}))).toEqual({ verdict: "skip" });
  });

  it("session.agent.ended is acknowledged (the watchdog is card 2)", () => {
    expect(JSON.parse(dispatch("session.agent.ended", { session_id: "s1" }))).toEqual({
      verdict: "allow",
      payload: { ok: true },
    });
  });
});
