// The page's card-2 routes (PLAN.md, Page → HTTP Routes): the run page's full
// answer, one review's findings, and the owner's POST routes for recording a
// change, adjusting pane boxes and waiving a MINOR.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { UI_ROUTES, API } from "../src/http";
import { ok, reviewRole, review, reviews, run, seedReviewing, seedRun, setPanes } from "./seed";

function get(path: string, query = ""): { status: number; json: any } {
  const out = JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}${path}`, query }));
  return { status: out.payload.status, json: JSON.parse(out.payload.body) };
}

function post(path: string, body: any, user = "u1"): { status: number; json: any } {
  const out = JSON.parse(
    dispatch("http.request.authed", {
      method: "POST",
      path: `${API}${path}`,
      query: "",
      body: JSON.stringify(body),
      user: { id: user },
    }),
  );
  return { status: out.payload.status, json: JSON.parse(out.payload.body) };
}

describe("the declared routes", () => {
  it("are exactly the ones the manifest offers", () => {
    expect(UI_ROUTES).toEqual([
      `GET ${API}/state`,
      `GET ${API}/run`,
      `GET ${API}/files`,
      `GET ${API}/findings`,
      `GET ${API}/env`,
      `GET ${API}/image`,
      `POST ${API}/start`,
      `POST ${API}/change`,
      `POST ${API}/panes`,
      `POST ${API}/waive`,
      `POST ${API}/cancel`,
    ]);
  });
});

describe("GET run", () => {
  it("carries the run, its reviews, per-role state, findings, ledger, changes and panes", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "dialogue", {
      findings: { 2: { message: "Line 218 has no pane", severity: "BLOCKER" } },
      report: { headline: "218 lines", lines: [{ line: 218, pane: null, status: "missing" }] },
    });
    const r = get("/run", `id=${seeded.runId}`);
    expect(r.status).toBe(200);
    const j = r.json;

    expect(j.run).toMatchObject({ id: seeded.runId, status: "reviewing", live: true, sb_rev: 1, pane_count: 5 });
    expect(j.roles.length).toBe(14);
    expect(j.phases.length).toBe(8);
    expect(j.review).toBe(seeded.reviewId);

    expect(j.reviews.length).toBe(1);
    expect(j.reviews[0]).toMatchObject({
      id: seeded.reviewId,
      kind: "full",
      label: "Round 1 · full pass",
      status: "running",
      scope: [0, 1, 2, 3, 4],
      findings: 1,
      seconds_left: 0,
      tally: { fixed: 0, still: 0, new: 0 },
    });
    // Per-role state, in the run's role order, for the Sessions list.
    expect(j.reviews[0].sessions.map((s: any) => s.role)).toEqual(["dialogue", "anatomy"]);
    expect(j.reviews[0].sessions[0]).toMatchObject({
      status: "findings",
      model: "claude:claude-opus-5",
      findings: 1,
      reports: 1,
    });
    expect(j.reviews[0].sessions[1]).toMatchObject({ status: "queued", session_id: null });

    expect(j.findings.length).toBe(1);
    expect(j.findings[0]).toMatchObject({
      ledger_id: "SB-F001",
      role: "dialogue",
      pane: 2,
      severity: "BLOCKER",
      computed: false,
      kind: null,
    });
    expect(j.ledger).toEqual([expect.objectContaining({ id: "SB-F001", status: "open" })]);
    expect(j.changes).toEqual([]);

    // Panes without any image data, each with the findings against it.
    expect(j.panes_sb_rev).toBe(1);
    expect(j.panes.length).toBe(5);
    expect(j.panes[2]).toMatchObject({
      index: 2,
      label: "S4-03",
      scene: "S4",
      findings: 1,
      image_path: "boards/ch4/S4-03.png",
    });
    expect(JSON.stringify(j.panes)).not.toContain("iVBORw0");

    // The reviewer views come from the reports documents.
    expect(j.reports.dialogue).toMatchObject({ headline: "218 lines" });
    expect(j.counts).toMatchObject({
      open_findings: 1,
      severity: { BLOCKER: 1, MAJOR: 0, MINOR: 0 },
      ledger: expect.objectContaining({ open: 1 }),
    });
    expect(j.counts.findings_by_review[seeded.reviewId]).toBe(1);
    expect(j.activity.length).toBeGreaterThan(2);
  });

  it("shows the panes the live review froze, not a newer revision", () => {
    const seeded = seedReviewing();
    // A redraw while round 1 runs makes r2; the page keeps showing r1.
    ok("sbr_set_panes", { panes: [{ label: "S4-01", image: "boards/ch4/S4-01.png" }] });
    const j = get("/run", `id=${seeded.runId}`).json;
    expect(j.run.sb_rev).toBe(2);
    expect(j.panes_sb_rev).toBe(1);
    expect(j.panes.length).toBe(5);
  });

  it("counts the seconds left on a batching review", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "dialogue");
    reviewRole(seeded.reviewId, "anatomy");
    ok("sbr_submit_change", { summary: "Redrew S4-03", panes: [2] });
    const j = get("/run", `id=${seeded.runId}`).json;
    const change = j.reviews.find((r: any) => r.kind === "change");
    expect(change.status).toBe("batching");
    expect(change.seconds_left).toBeGreaterThan(50);
    expect(change.sessions).toEqual([]);
    expect(j.changes.length).toBe(1);
    expect(j.changes[0]).toMatchObject({ summary: "Redrew S4-03", panes: [2], submitted_by: expect.any(String) });
  });

  it("names a run that is not there", () => {
    seedRun();
    const r = get("/run", "id=nope");
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("run nope not found");
  });
});

describe("GET findings", () => {
  it("returns one review's findings with their severities", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "dialogue", { findings: { 2: { message: "Line 218 has no pane" } } });
    reviewRole(seeded.reviewId, "anatomy");
    const r = get("/findings", `id=${seeded.runId}&review=${seeded.reviewId}`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      review_id: seeded.reviewId,
      counts: { BLOCKER: 0, MAJOR: 1, MINOR: 0 },
    });
    expect(r.json.findings.length).toBe(1);
    const bad = get("/findings", `id=${seeded.runId}&review=rv-nope`);
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain("is not a review of run");
  });
});

describe("POST change", () => {
  it("records the owner's change and batches it like a session's", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "dialogue");
    reviewRole(seeded.reviewId, "anatomy");
    // Round 1 was clear, so the next tick starts the final review; the
    // owner's change then supersedes it and its panes join the new batch.
    get("/run", `id=${seeded.runId}`);
    const final = reviews(seeded.runId).find((x) => x.kind === "final")!;
    expect(final).toBeTruthy();
    const r = post("/change", { id: seeded.runId, summary: "Redrew the hatch", panes: [1, 2] });
    expect(r.status).toBe(200);
    expect(r.json.change).toMatchObject({ summary: "Redrew the hatch", panes: [1, 2], submitted_by: "user:u1" });
    expect(r.json.review).toMatchObject({ status: "batching", label: "Change review 1", scope: [0, 1, 2, 3, 4] });
    expect(r.json.joined).toBe(false);
    expect(r.json.superseded).toBe(final.id);
    expect(review(seeded.runId, final.id).status).toBe("superseded");

    const second = post("/change", { id: seeded.runId, summary: "And the valve", panes: [4] });
    expect(second.json.joined).toBe(true);
    expect(second.json.review.scope).toEqual([0, 1, 2, 3, 4]);
  });

  it("names the field it refuses", () => {
    const seeded = seedReviewing();
    expect(post("/change", { id: seeded.runId }).json.error).toContain("summary is required");
    expect(post("/change", { id: seeded.runId, summary: "x", panes: [9] }).json.error).toContain(
      "panes[0] must be a whole number from 0 to 4",
    );
    expect(post("/change", { id: seeded.runId, summary: "x", pane: [1] }).json.error).toContain(
      "unknown argument pane",
    );
  });
});

describe("POST panes", () => {
  it("adjusts the boxes on a page image and makes a new revision", () => {
    const seeded = seedRun({ labels: ["S4-01", "S4-02"] });
    ok("sbr_set_panes", {
      panes: [
        { label: "S4-01", page: 1, page_image: "boards/ch4/S4-01.png", box: [0, 0, 0.5, 1] },
        { label: "S4-02", page: 1, page_image: "boards/ch4/S4-01.png", box: [0.5, 0, 0.5, 1] },
      ],
    });
    const r = post("/panes", {
      id: seeded.runId,
      boxes: [{ index: 1, box: [0.55, 0.05, 0.4, 0.9] }],
    });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ sb_rev: 2, pane_count: 2, adjusted: ["S4-02"] });
    const after = run(seeded.runId);
    expect(after.sb_rev).toBe(2);
    const page = get("/run", `id=${seeded.runId}`).json;
    expect(page.panes[1].box).toEqual([0.55, 0.05, 0.4, 0.9]);
    // The revision it replaced is still readable.
    expect(get("/run", `id=${seeded.runId}`).json.panes_sb_rev).toBe(2);
  });

  it("takes a pane by label too, and refuses a pane that is its own image", () => {
    const seeded = seedRun({ labels: ["S4-01"] });
    setPanes(seeded);
    expect(post("/panes", { id: seeded.runId, boxes: [{ label: "S4-01", box: [0, 0, 1, 1] }] }).json.error).toContain(
      "is its own image, so it has no rectangle on a page to adjust",
    );
    expect(post("/panes", { id: seeded.runId, boxes: [{ index: 7, box: [0, 0, 1, 1] }] }).json.error).toContain(
      "names no pane of storyboard r1",
    );
    expect(post("/panes", { id: seeded.runId, boxes: [] }).json.error).toContain("boxes is required");
  });

  it("is refused while a review is under way: that is a change", () => {
    const seeded = seedReviewing();
    const r = post("/panes", { id: seeded.runId, boxes: [{ index: 0, box: [0, 0, 1, 1] }] });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("adjust the boxes before a review runs");
    expect(r.json.error).toContain("use Record change instead");
  });
});

describe("POST waive", () => {
  it("settles a MINOR and lets the final review start", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "anatomy", {
      findings: { 2: { severity: "MINOR", message: "Six fingers on the right hand" } },
    });
    reviewRole(seeded.reviewId, "dialogue");
    expect(run(seeded.runId).open_findings).toBe(1);

    const r = post("/waive", { id: seeded.runId, ledger_id: "SB-F001", note: "stylised" });
    expect(r.status).toBe(200);
    expect(r.json.open_findings).toBe(0);
    // Nothing is open and nothing is pending, so the final review is on.
    const final = reviews(seeded.runId).find((x) => x.kind === "final");
    expect(final).toBeTruthy();
    expect(review(seeded.runId, final!.id).status).toBe("running");
  });

  it("names a ledger id it does not know", () => {
    const seeded = seedReviewing();
    expect(post("/waive", { id: seeded.runId, ledger_id: "SB-F404" }).json.error).toContain(
      "is not in run",
    );
  });
});

// ── Card 4: the page's own additions ─────────────────────────────────────────

function getWith(path: string, query: string, headers: Record<string, string>): { status: number; json: any } {
  const out = JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}${path}`, query, headers }));
  return { status: out.payload.status, json: JSON.parse(out.payload.body) };
}

describe("GET run with review=", () => {
  it("switches the whole answer to an earlier review and keeps naming the live one", () => {
    const seeded = seedReviewing();
    reviewRole(seeded.reviewId, "dialogue", {
      findings: { 2: { message: "Line 218 has no pane" } },
      report: { headline: "round 1 lines" },
    });
    reviewRole(seeded.reviewId, "anatomy");
    ok("sbr_submit_change", { summary: "Redrew S4-03", panes: [2] });
    const live = get("/run", `id=${seeded.runId}`).json;
    const change = live.reviews.find((r: any) => r.kind === "change");
    expect(live.review).toBe(change.id);
    expect(live.live_review).toBe(change.id);
    expect(live.findings).toEqual([]);

    const old = get("/run", `id=${seeded.runId}&review=${seeded.reviewId}`).json;
    expect(old.review).toBe(seeded.reviewId);
    expect(old.live_review).toBe(change.id);
    expect(old.findings.length).toBe(1);
    expect(old.reports.dialogue).toMatchObject({ headline: "round 1 lines" });
    expect(old.panes[2].findings).toBe(1);
    expect(old.counts.severity.MAJOR).toBe(1);

    const bad = get("/run", `id=${seeded.runId}&review=rv-nope`);
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain("rv-nope is not a review of run");
  });
});

describe("GET run env", () => {
  it("is null before the first environment commit", () => {
    const seeded = seedReviewing();
    const j = get("/run", `id=${seeded.runId}`).json;
    expect(j.env).toBe(null);
    expect(j.env_rev).toBe(0);
  });

  it("carries the model of the revision the shown review froze, merged when split per room", () => {
    const seeded = seedReviewing();
    const docs = seeded.host.docs;
    const r = run(seeded.runId);
    docs[`runs/${seeded.runId}`] = { ...r, env_rev: 2 };
    const rv = review(seeded.runId, seeded.reviewId);
    docs[`reviews/${seeded.runId}:${seeded.reviewId}`] = { ...rv, env_rev: 1 };
    docs[`env/${seeded.runId}:1`] = { rooms: [{ id: "A", name: "Airlock", x: 0, y: 0, w: 8, h: 9 }], walls: [], cameras: { 0: { x: 1, y: 1 } } };
    docs[`env/${seeded.runId}:2`] = { model: { rooms: [{ id: "A", name: "Airlock", x: 0, y: 0, w: 8, h: 9 }], items: [{ id: "L-1" }] }, rooms_split: ["O"] };
    docs[`env/${seeded.runId}:2:O`] = { rooms: [{ id: "O", name: "Ops", x: 20, y: 0, w: 10, h: 10 }], items: [{ id: "K-1" }], cameras: { 3: { x: 22, y: 2 } } };
    const frozen = get("/run", `id=${seeded.runId}`).json;
    expect(frozen.env_rev).toBe(1);
    expect(frozen.env.rooms.map((x: any) => x.id)).toEqual(["A"]);

    docs[`reviews/${seeded.runId}:${seeded.reviewId}`] = { ...rv, env_rev: 0 };
    const latest = get("/run", `id=${seeded.runId}`).json;
    expect(latest.env_rev).toBe(2);
    expect(latest.env.rooms.map((x: any) => x.id)).toEqual(["A", "O"]);
    expect(latest.env.items.map((x: any) => x.id)).toEqual(["L-1", "K-1"]);
    expect(latest.env.cameras).toEqual({ 3: { x: 22, y: 2 } });
  });
});

describe("GET files", () => {
  it("lists the folder live when the page has that folder's scope, and keeps the index", () => {
    const seeded = seedRun();
    const live = getWith("/files", "folder=f1", { "x-peckboard-folder-id": "f1" });
    expect(live.status).toBe(200);
    expect(live.json).toMatchObject({ folder_id: "f1", available: true, live: true });
    expect(live.json.files.map((f: any) => [f.path, f.kind])).toContainEqual(["manuscript/ch4.md", "text"]);
    expect(live.json.dirs).toEqual([{ path: "boards/ch4", images: 5 }]);
    expect(seeded.host.docs["files/f1"]).toBeTruthy();

    // The sidebar page has no scope: it reads the kept index.
    const kept = getWith("/files", "folder=f1", {});
    expect(kept.json).toMatchObject({ available: true, live: false });
    expect(kept.json.hint).toContain("Folders → book");
  });

  it("says how to get a list when there is none, and names an unknown folder", () => {
    seedRun();
    const none = getWith("/files", "folder=f1", {});
    expect(none.json).toMatchObject({ folder_id: "f1", available: false, live: false });
    expect(none.json.hint).toContain("Open Storyboards from Folders → book");
    const bad = getWith("/files", "folder=nope", {});
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain("is not a Peckboard folder");
  });

  it("skips hidden and build directories and files that are neither text, image nor PDF", async () => {
    const { buildIndex } = await import("../src/files");
    const idx = buildIndex(
      "f1",
      {
        files: [
          { path: "ms/ch1.md", size: 10 },
          { path: ".git/x.md", size: 1 },
          { path: "node_modules/a/readme.md", size: 1 },
          { path: "boards/a.png", size: 5 },
          { path: "boards/b.jpg", size: 5 },
          { path: "book.pdf", size: 50 },
          { path: "src/main.rs", size: 9 },
        ],
        truncated: false,
      },
      "2026-12-12T00:00:00.000Z",
    );
    expect(idx.files.map((f) => f.path)).toEqual(["boards/a.png", "boards/b.jpg", "book.pdf", "ms/ch1.md"]);
    expect(idx.dirs).toEqual([{ path: "boards", images: 2 }]);
  });
});

describe("GET state scope", () => {
  it("names the folder the page was opened from", () => {
    seedRun();
    expect(getWith("/state", "", { "x-peckboard-folder-id": "f1" }).json.scope_folder).toBe("f1");
    expect(getWith("/state", "", {}).json.scope_folder).toBe(null);
  });
});