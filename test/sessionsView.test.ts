// The live Sessions view (src/sessionsView.ts): status derivation, progress
// per role, event compaction and its caps, blocked-first ordering, the feed
// of sbr_* arguments, and the owner-only `GET sessions` route.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { API } from "../src/http";
import { getRun, putRun } from "../src/store";
import {
  SV_LIMITS,
  type FeedItem,
  artistProgress,
  bannerOf,
  compactEvents,
  deriveStatus,
  envProgress,
  findingsProgress,
  fixProgress,
  latestSeq,
  orchestratorProgress,
  reviewerProgress,
  shortArgs,
  shortTool,
  sortTiles,
  statusGroup,
  tailState,
} from "../src/sessionsView";
import { setHandlers } from "./fakeHost";
import { ok, reviewRole, seedReviewing } from "./seed";

const BASE = { exists: true, usage_limit: false, approval_pending: false, failed: false, turn_open: false, owes_answer: false };

describe("status", () => {
  it("derives every status, in priority order", () => {
    expect(deriveStatus({ ...BASE, exists: false, turn_open: true, usage_limit: true })).toBe("gone");
    expect(deriveStatus({ ...BASE, usage_limit: true, approval_pending: true })).toBe("usage_limit");
    expect(deriveStatus({ ...BASE, approval_pending: true, failed: true })).toBe("awaiting_approval");
    expect(deriveStatus({ ...BASE, failed: true, turn_open: true })).toBe("failed");
    expect(deriveStatus({ ...BASE, turn_open: true, owes_answer: true })).toBe("working");
    expect(deriveStatus({ ...BASE, owes_answer: true })).toBe("waiting_originator");
    expect(deriveStatus(BASE)).toBe("idle_done");
  });

  it("reads the turn and an open question off the slim tail", () => {
    const ev = (kind: string, seq = 1) => ({ seq, kind, name: null });
    expect(tailState(null)).toBe(null);
    expect(tailState([])).toEqual({ turn_open: false, approval_pending: false });
    expect(tailState([ev("agent-start"), ev("agent-tool-start"), ev("agent-tool-end")])).toEqual({ turn_open: true, approval_pending: false });
    expect(tailState([ev("agent-start"), ev("agent-text"), ev("agent-end")])).toEqual({ turn_open: false, approval_pending: false });
    // A long turn whose start fell out of the tail is still running.
    expect(tailState([ev("agent-thinking"), ev("agent-tool-start")])?.turn_open).toBe(true);
    expect(tailState([ev("agent-start"), ev("question")])).toEqual({ turn_open: true, approval_pending: true });
    expect(tailState([ev("question"), ev("question-resolved"), ev("agent-end")])?.approval_pending).toBe(false);
  });

  it("groups statuses for the chips", () => {
    expect(statusGroup("working")).toBe("working");
    expect(statusGroup("awaiting_approval")).toBe("waiting");
    expect(statusGroup("waiting_originator")).toBe("waiting");
    for (const s of ["usage_limit", "failed", "gone", "idle_done"] as const) expect(statusGroup(s)).toBe("stopped");
  });

  it("puts blocked tiles first, then working, waiting and idle, in role order", () => {
    const t = (role: string, status: any, round = 1) => ({ role, status, review: { round } });
    const sorted = sortTiles([
      t("orchestrator", "idle_done"),
      t("dialogue", "working"),
      t("anatomy", "waiting_originator"),
      t("framing", "usage_limit"),
      t("character", "awaiting_approval"),
      t("coverage", "gone"),
      t("environment", "failed"),
      t("fix_desk", "working"),
    ]);
    expect(sorted.map((x) => `${x.role}:${x.status}`)).toEqual([
      "character:awaiting_approval",
      "environment:failed",
      "coverage:gone",
      "framing:usage_limit",
      "dialogue:working",
      "fix_desk:working",
      "anatomy:waiting_originator",
      "orchestrator:idle_done",
    ]);
  });

  it("explains a paused or stopped run in the banner", () => {
    expect(bannerOf({ status: "reviewing", owner_reason: null, owner_pause: null, error: null })).toBe(null);
    expect(bannerOf({ status: "closed", owner_reason: null, owner_pause: null, error: null })).toBe(null);
    expect(
      bannerOf({ status: "needs-owner", owner_reason: "Framing hit a usage limit", owner_pause: { kind: "usage_limit", role: "framing", session_id: "s9", resume_status: "reviewing" }, error: null }),
    ).toMatchObject({ kind: "paused", tone: "warn", title: "Paused · usage limit", text: "Framing hit a usage limit", session_id: "s9" });
    expect(bannerOf({ status: "failed", owner_reason: null, owner_pause: null, error: "boom" })).toMatchObject({ kind: "stopped", tone: "bad", text: "boom" });
  });
});

describe("progress per role", () => {
  const st = (over: Record<string, unknown> = {}): any => ({
    role: "anatomy",
    model: "m",
    session_id: "s",
    status: "live",
    current_pane: 5,
    activity: "",
    panes: { 3: "clear", 4: "finding", 5: "checking", 6: "pending", 7: "pending" },
    findings: 1,
    reports: 0,
    progress_seq: 0,
    seq_at_last_end: 0,
    idle_ends: 0,
    sweep_owed: 2,
    briefed_at: null,
    finished_at: null,
    ...over,
  });

  it("reviewer: pane x/y, findings, sweep panes owed", () => {
    expect(reviewerProgress(st(), [3, 4, 5, 6, 7])).toEqual({ text: "Pane 3/5 · 1 finding · 2 sweep panes owed", pct: 40 });
    expect(reviewerProgress(st({ status: "queued", current_pane: null, panes: {}, findings: 0, sweep_owed: 0 }), [3, 4])).toEqual({ text: "Queued · 0 findings", pct: 0 });
    expect(reviewerProgress(st({ status: "findings", current_pane: null, findings: 3, sweep_owed: 0 }), [3, 4, 5, 6, 7])).toEqual({ text: "Done · 5 panes · 3 findings", pct: 100 });
  });

  it("artist: drawn x/y, or redraw x/y", () => {
    expect(artistProgress({ drawn: { a: {} as any, b: {} as any }, redraw: null, current: "S4-03" }, 12)).toEqual({ text: "Drawn 2/12 · on S4-03", pct: 17 });
    expect(
      artistProgress({ drawn: {}, current: null, redraw: { pane_ids: ["S4-02", "S4-05"], done: { "S4-02": {} as any }, notes: "", started_at: "" } }, 12),
    ).toEqual({ text: "Redraw 1/2", pct: 50 });
    expect(artistProgress(null, 0)).toEqual({ text: "Drawn 0/0", pct: null });
  });

  it("findings reviewer: triaged x/y, pending and disputed", () => {
    expect(findingsProgress({ triaged: 4, total: 8, pending: 2, disputed: 1 })).toEqual({ text: "Triaged 4/8 · 2 pending · 1 disputed", pct: 50 });
    expect(findingsProgress({ triaged: 0, total: 0, pending: 0, disputed: 0 })).toEqual({ text: "Triaged 0/0 · 0 pending", pct: null });
  });

  it("environment builder: revision and open checks", () => {
    expect(envProgress(0, null).text).toBe("Building the first revision");
    expect(envProgress(8, 3).text).toBe("Env r8 · 3 open checks");
    expect(envProgress(8, 0).text).toBe("Env r8 · no open checks");
  });

  it("fix desk: tickets handed in, accepted and in conflict", () => {
    expect(fixProgress([{ status: "proposed" }, { status: "accepted" }, { status: "queued" }, { status: "conflict" }])).toEqual({
      text: "Tickets 3/4 · 1 accepted · 1 conflict",
      pct: 75,
    });
  });

  it("orchestrator: phase and what it waits on", () => {
    expect(orchestratorProgress({ phase: "review", status: "reviewing", now: "x", mode: undefined }, "3 reviewers").text).toBe("Review · waiting on 3 reviewers");
    expect(orchestratorProgress({ phase: "intake", status: "intake", now: "Registering panes", mode: undefined }, null)).toEqual({ text: "Intake · Registering panes", pct: 0 });
  });

  it("caps the progress line", () => {
    expect(envProgress(1, 1).text.length).toBeLessThanOrEqual(SV_LIMITS.progress);
    expect(orchestratorProgress({ phase: "review", status: "reviewing", now: "n".repeat(400), mode: undefined }, null).text.length).toBe(SV_LIMITS.progress);
  });
});

describe("event compaction", () => {
  const feed = (tool: string, args: string, at = "2026-12-12T10:00:00.000Z", error: string | null = null): FeedItem => ({ at, tool, args, error });

  it("shortens tool names and arguments", () => {
    expect(shortTool("mcp__peckboard__sbr_pane_done")).toBe("sbr_pane_done");
    expect(shortTool("Read")).toBe("Read");
    expect(shortArgs({ run_id: "sbx", pane: 3, result: "clear" })).toBe('{pane: 3, result: "clear"}');
    expect(shortArgs({ panes: [1, 2, 3, 4, 5], box: [0.1, 0.2], note: { a: 1 } })).toBe("{panes: [5], box: [0.1, 0.2], note: {…}}");
    expect(shortArgs({ message: "x".repeat(200) })).toBe(`{message: "${"x".repeat(23)}…"}`);
    expect(shortArgs({ a: "y".repeat(30), b: "y".repeat(30), c: "y".repeat(30), d: 1 }).length).toBe(SV_LIMITS.args);
    expect(shortArgs(null)).toBe("");
  });

  it("pairs sbr_* calls with their recorded arguments, newest first, and maps every kind", () => {
    const tail = [
      { seq: 10, kind: "agent-start", name: null },
      { seq: 11, kind: "user", name: null },
      { seq: 12, kind: "agent-thinking", name: null },
      { seq: 13, kind: "agent-thinking", name: null },
      { seq: 14, kind: "agent-tool-start", name: "mcp__peckboard__sbr_pane_done" },
      { seq: 15, kind: "agent-tool-end", name: null },
      { seq: 16, kind: "agent-tool-start", name: "Read" },
      { seq: 17, kind: "agent-tool-start", name: "mcp__peckboard__sbr_pane_done" },
      { seq: 18, kind: "question", name: null },
      { seq: 19, kind: "question-resolved", name: null },
      { seq: 20, kind: "error", name: null },
      { seq: 21, kind: "agent-text", name: null },
      { seq: 22, kind: "agent-end", name: null },
    ];
    const out = compactEvents(tail, [feed("sbr_pane_done", "{pane: 1}", "2026-12-12T10:00:01.000Z"), feed("sbr_pane_done", "{pane: 2}", "2026-12-12T10:00:02.000Z", "pane 2 is not in scope")], 50);
    expect(out.map((e) => [e.seq, e.kind, e.text])).toEqual([
      [10, "text", "▸ turn started"],
      [11, "text", "← message received"],
      [13, "text", "… thinking"],
      [14, "tool", "→ sbr_pane_done({pane: 1})"],
      [16, "tool", "→ Read()"],
      [17, "error", "✕ sbr_pane_done: pane 2 is not in scope"],
      [18, "approval", "? waiting for an approval or an answer"],
      [19, "approval", "✓ answered"],
      [20, "error", "✕ error"],
      [21, "text", "✎ wrote a reply"],
      [22, "text", "■ turn ended"],
    ]);
    expect(out[3].ts).toBe("2026-12-12T10:00:01.000Z");
    expect(out[4].ts).toBe(null);
  });

  it("keeps the newest `max` lines and caps every line", () => {
    const tail = [...Array(120)].map((_, k) => ({ seq: k + 1, kind: "agent-tool-start", name: "Read" }));
    const eight = compactEvents(tail, [], SV_LIMITS.events);
    expect(eight.length).toBe(8);
    expect(eight[0].seq).toBe(113);
    expect(eight[7].seq).toBe(120);
    expect(compactEvents(tail, [], SV_LIMITS.fullEvents).length).toBe(50);
    const long = compactEvents([{ seq: 1, kind: "agent-tool-start", name: "sbr_finding" }], [feed("sbr_finding", "z".repeat(400))], 8);
    expect(long[0].text.length).toBe(SV_LIMITS.text);
    expect(long[0].text.endsWith("…")).toBe(true);
  });

  it("falls back to the plugin's feed when core's tail is unknown", () => {
    const items = [...Array(12)].map((_, k) => feed("sbr_pane_start", `{pane: ${k}}`));
    const out = compactEvents(null, items, 8);
    expect(out.length).toBe(8);
    expect(out[7].text).toBe("→ sbr_pane_start({pane: 11})");
  });

  it("finds the newest seq with few probes, and from a hint with two", () => {
    let calls = 0;
    const probe = (last: number) => (after: number) => {
      calls++;
      return last > after;
    };
    expect(latestSeq("probe-a", probe(1234))).toBe(1234);
    expect(calls).toBeLessThan(30);
    calls = 0;
    expect(latestSeq("probe-a", probe(1234))).toBe(1234);
    expect(calls).toBe(2);
    calls = 0;
    expect(latestSeq("probe-a", probe(1240))).toBe(1240);
    expect(calls).toBeLessThan(12);
    // A cleared log starts over.
    expect(latestSeq("probe-a", probe(3))).toBe(3);
    expect(latestSeq("probe-b", probe(0))).toBe(0);
  });
});

/// Core's slim tail for the fake host: `events[sid]` in seq order.
function eventsHost(events: Record<string, { kind: string; name?: string }[]>, alive?: string[]) {
  return {
    peckboard_session_events: ({ session_id, after_seq, limit }: any) => {
      const all = (events[session_id] ?? []).map((e, k) => ({ seq: k + 1, kind: e.kind, name: e.name ?? null }));
      const out = all.filter((e) => e.seq > (after_seq ?? 0)).slice(0, limit ?? 200);
      return { events: out, latest_seq: out.length ? out[out.length - 1].seq : null };
    },
    peckboard_list_sessions_brief: () => ({
      sessions: (alive ?? Object.keys(events)).map((id) => ({ session_id: id, last_activity: null })),
    }),
  };
}

function getSessions(query: string, user: string | null = "u1"): { status: number; json: any } {
  const out = JSON.parse(
    dispatch("http.request.authed", { method: "GET", path: `${API}/sessions`, query, ...(user ? { user: { id: user } } : {}) }),
  );
  return { status: out.payload.status, json: JSON.parse(out.payload.body) };
}

describe("GET sessions", () => {
  it("is the owner's: a request without a verified user (a session token) gets 401", () => {
    const seeded = seedReviewing();
    const r = getSessions(`id=${seeded.runId}`, null);
    expect(r.status).toBe(401);
    expect(r.json.error).toMatch(/owner only/);
  });

  it("answers one tile per run session with status, progress, events and links", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "dialogue");
    const anatomy = { sessionId: "rev-anatomy-1" };
    ok("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, anatomy);
    ok("sbr_pane_start", { pane: 0 }, anatomy);
    ok("sbr_pane_done", { pane: 0, result: "clear" }, anatomy);
    ok("sbr_pane_start", { pane: 1 }, anatomy);
    setHandlers({
      ...seeded.host.handlers,
      ...eventsHost(
        {
          s1: [{ kind: "agent-start" }, { kind: "agent-tool-start", name: "mcp__peckboard__sbr_phase" }, { kind: "agent-end" }],
          "rev-dialogue-1": [{ kind: "agent-start" }, { kind: "agent-text" }, { kind: "agent-end" }],
          "rev-anatomy-1": [
            { kind: "agent-start" },
            { kind: "agent-tool-start", name: "mcp__peckboard__sbr_pane_done" },
            { kind: "agent-tool-start", name: "mcp__peckboard__sbr_pane_start" },
          ],
        },
        ["s1", "rev-dialogue-1", "rev-anatomy-1"],
      ),
    });
    const sentBefore = seeded.host.sent.length;
    const runBefore = JSON.stringify(getRun(seeded.runId));
    const r = getSessions(`id=${seeded.runId}`);
    expect(r.status).toBe(200);
    const j = r.json;
    expect(j.run).toMatchObject({ id: seeded.runId, status: "reviewing", live: true });
    expect(j.banner).toBe(null);
    expect(j.review).toMatchObject({ id: seeded.reviewId, kind: "full", round: 0 });
    expect(j.events_source).toBe("core");
    const by = Object.fromEntries(j.tiles.map((t: any) => [t.role, t]));
    expect(Object.keys(by).sort()).toEqual(["anatomy", "dialogue", "orchestrator"]);
    // Working first, then the idle.
    expect(j.tiles[0].role).toBe("anatomy");
    expect(by.anatomy).toMatchObject({
      status: "working",
      status_label: "Working",
      label: "Anatomy",
      initials: "AN",
      model: "claude:claude-opus-5",
      progress: "Pane 2/5 · 0 findings",
      pct: 20,
      links: { session: "rev-anatomy-1", room: null },
      blocked: false,
    });
    expect(by.anatomy.events.map((e: any) => e.text)).toEqual([
      "▸ turn started",
      '→ sbr_pane_done({pane: 0, result: "clear"})',
      "→ sbr_pane_start({pane: 1})",
    ]);
    expect(by.dialogue).toMatchObject({ status: "idle_done", progress: "Done · 5 panes · 0 findings", pct: 100 });
    expect(by.orchestrator.status).toBe("idle_done");
    expect(by.orchestrator.progress).toMatch(/^Review · waiting on 1 reviewer/);
    expect(j.counts).toEqual({ all: 3, working: 1, waiting: 0, stopped: 2 });
    // Reading it changes nothing and sends nothing.
    expect(seeded.host.sent.length).toBe(sentBefore);
    expect(JSON.stringify(getRun(seeded.runId))).toBe(runBefore);
  });

  it("calls a deleted session gone, a usage-limited one blocked, and gives `full` its 50 events", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "dialogue", { skipReport: true });
    const many = [{ kind: "agent-start" }, ...[...Array(80)].map(() => ({ kind: "agent-tool-start", name: "Read" }))];
    setHandlers({ ...seeded.host.handlers, ...eventsHost({ s1: many, "rev-dialogue-1": many }, ["s1"]) });
    const run = getRun(seeded.runId)!;
    putRun({ ...run, status: "needs-owner", owner_reason: "the orchestrator hit a usage limit: 429", owner_pause: { kind: "usage_limit", role: "orchestrator", session_id: "s1", resume_status: "reviewing" } });

    const r = getSessions(`id=${seeded.runId}`).json;
    expect(r.banner).toMatchObject({ kind: "paused", title: "Paused · usage limit", pause_kind: "usage_limit" });
    const by = Object.fromEntries(r.tiles.map((t: any) => [t.role, t]));
    expect(by.orchestrator).toMatchObject({ status: "usage_limit", blocked: true });
    expect(by.dialogue).toMatchObject({ status: "gone", status_label: "Gone", blocked: true });
    expect(by.orchestrator.events.length).toBe(SV_LIMITS.events);

    const full = getSessions(`id=${seeded.runId}&full=s1`).json;
    expect(full.full).toBe("s1");
    const orc = full.tiles.find((t: any) => t.session_id === "s1");
    expect(orc.events.length).toBe(SV_LIMITS.fullEvents);
    expect(JSON.stringify(full).length).toBeLessThan(40000);
  });

  it("keeps working on core's tail being unreadable: the plugin's own sbr_* feed stands in", () => {
    const seeded = seedReviewing();
    setHandlers({
      ...seeded.host.handlers,
      peckboard_session_events: () => ({ error: "denied" }),
      peckboard_list_sessions_brief: () => ({ error: "denied" }),
    });
    const r = getSessions(`id=${seeded.runId}`).json;
    expect(r.events_source).toBe("plugin");
    const orc = r.tiles.find((t: any) => t.role === "orchestrator");
    // Never "gone" on a failed read; the orchestrator's own sbr_* calls show.
    expect(orc.status).not.toBe("gone");
    expect(orc.events.map((e: any) => e.text)).toContain("→ sbr_phase({phase: \"review\"})");
  });

  it("collapses an earlier review's reviewers and says which session owes the room an answer", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "dialogue", { findings: { 2: { message: "Line 218 has no pane" } } });
    setHandlers({ ...seeded.host.handlers, ...eventsHost({ s1: [], "rev-dialogue-1": [] }) });
    // The originator was asked to agree to a resolution of its finding.
    const docs = seeded.host.docs as Record<string, any>;
    const ledger = docs[`ledger/${seeded.runId}`];
    const id = Object.keys(ledger.entries)[0];
    ledger.entries[id].originator = { role: "dialogue", session_id: "rev-dialogue-1", review_id: seeded.reviewId };
    ledger.entries[id].pending_resolution = {
      id: "PR-1",
      status: "fixed",
      rationale: "redrawn",
      evidence: { sb_rev: 1, env_rev: 0, looks_rev: 0, pane_sha: null },
      proposer: { role: "findings_reviewer", session_id: "fr", via: "findings reviewer" },
      at: "2026-12-12T10:00:00.000Z",
      notified: true,
      nudges: 0,
      disputed: false,
      escalated: null,
    };
    const r = getSessions(`id=${seeded.runId}`).json;
    const dl = r.tiles.find((t: any) => t.role === "dialogue");
    expect(dl).toMatchObject({ status: "waiting_originator", status_label: "Owes an answer", links: { room: id } });
    expect(r.counts.waiting).toBe(1);
    expect(r.earlier).toEqual([]);
  });
});
