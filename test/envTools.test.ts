// The environment tools and the computed findings (PLAN.md, Environment
// Model, Geometry Engine): `sbr_env_get`, `sbr_env_upsert`, `sbr_env_commit`
// and `sbr_geo_checks` driven through the real hook dispatch, the permission
// rules, the strict validation, the per-room splitting, and the computed
// findings a review carries.

import { beforeEach, describe, expect, it } from "vitest";
import { docStore, setHandlers } from "./fakeHost";
import { MOCK_PANES, mockUpsertArgs } from "./mockEnv";
import { err, ok, ORC, run, setPanes, seedRun, type Seeded } from "./seed";
import { emptyEnv, type EnvItem, type Finding } from "../src/types";
import { getEnv, getFindings, getLedger, getReview, getSessionIndex, putEnv, putRun, putSessionIndex } from "../src/store";
import { dispatch } from "../src/lib";
import { recordComputedFindings } from "../src/flow";
import { saveLedgerEntry } from "../src/records";
import { API } from "../src/http";

/// The environment builder's session, and a timestamp for a planted model.
const ENV = { sessionId: "env-1" };
const AT = "2026-12-12T00:00:00.000Z";

/// A run with the mockup's twelve panes registered and no environment yet.
function seedPanes(roles: string[] = ["geospatial", "framing"]): Seeded {
  const seeded = seedRun({ roles, labels: MOCK_PANES });
  setPanes(seeded);
  return seeded;
}

/// Build and commit the mockup's environment as the environment builder.
function buildMock(seeded: Seeded, sid = ENV): any {
  ok("sbr_env_get", { run_id: seeded.runId }, sid);
  ok("sbr_env_upsert", mockUpsertArgs(), sid);
  return ok("sbr_env_commit", { summary: "the mockup set" }, sid);
}

/// The computed findings of a review, straight out of the store.
function computed(runId: string, reviewId: string): Finding[] {
  return getFindings(runId, reviewId).filter((f) => f.computed);
}

// ── sbr_env_get ─────────────────────────────────────────────────────────────

describe("sbr_env_get", () => {
  it("registers a fresh session as the environment builder and answers with an empty model", () => {
    const seeded = seedPanes();
    const got = ok("sbr_env_get", { run_id: seeded.runId }, ENV);
    expect(got.role).toBe("environment_builder");
    expect(got.env_rev).toBe(0);
    expect(got.committed_rev).toBe(0);
    expect(got.draft_rev).toBe(null);
    expect(got.env.rooms).toEqual([]);
    expect(got.pane_count).toBe(12);
    expect(got.panes[0]).toEqual({ pane: 0, label: "S4-01", scene: "S4" });
    expect(run(seeded.runId).env_session_id).toBe("env-1");
  });

  it("makes the session a run session, so it can no longer start or cancel runs", () => {
    const seeded = seedPanes();
    ok("sbr_env_get", { run_id: seeded.runId }, ENV);
    expect(err("sbr_start", { folder_id: "f1", title: "x", manuscript: "m", storyboard_source: "b" }, ENV)).toContain(
      "environment_builder",
    );
    expect(err("sbr_cancel", { id: seeded.runId }, ENV)).toContain("cannot cancel");
  });

  it("refuses a session that names another run", () => {
    const a = seedPanes();
    ok("sbr_env_get", { run_id: a.runId }, ENV);
    expect(err("sbr_env_get", { run_id: "rn-other" }, ENV)).toContain("cannot read the environment model on run");
  });

  it("needs a run id from a session that belongs to no run", () => {
    seedPanes();
    expect(err("sbr_env_get", {}, { sessionId: "nobody" })).toContain("run_id is required");
  });

  it("reads an earlier revision by number and refuses one that does not exist", () => {
    const seeded = seedPanes();
    buildMock(seeded);
    ok("sbr_env_upsert", { items: [{ id: "HV-03", x: 1.2, y: 1.2 }] }, ENV);
    ok("sbr_env_commit", {}, ENV);
    expect(run(seeded.runId).env_rev).toBe(2);
    const r1 = ok("sbr_env_get", { env_rev: 1 }, ENV);
    const r2 = ok("sbr_env_get", { env_rev: 2 }, ENV);
    expect(r1.env.items.find((i: any) => i.id === "HV-03").x).toBeCloseTo(7.4, 6);
    expect(r2.env.items.find((i: any) => i.id === "HV-03").x).toBeCloseTo(1.2, 6);
    expect(r1.env.committed).toBe(true);
    expect(err("sbr_env_get", { env_rev: 9 }, ENV)).toContain("does not exist");
  });

  it("only reads for an outside session once a model is committed; its first edit makes it the builder", () => {
    const seeded = seedPanes();
    buildMock(seeded);
    const chat = { sessionId: "chat-1" };
    const got = ok("sbr_env_get", { run_id: seeded.runId }, chat);
    expect(got.role).toBe(null);
    expect(got.env_rev).toBe(1);
    expect(got.env.items.length).toBeGreaterThan(0);
    expect(run(seeded.runId).env_session_id).toBe("env-1");
    expect(getSessionIndex("chat-1")).toBe(null);
    ok("sbr_env_upsert", { run_id: seeded.runId, items: [{ id: "HV-03", x: 1.2, y: 1.2 }] }, chat);
    expect(run(seeded.runId).env_session_id).toBe("chat-1");
  });

  it("hands the role back from a session that got it by a look, and refuses one that edited", () => {
    const seeded = seedPanes();
    buildMock(seeded);
    // What 1.11.3 left behind on a live run.
    putSessionIndex("chat-1", { run_id: seeded.runId, review_id: null, role: "environment_builder", progress_seq: 1 });
    putRun({ ...run(seeded.runId), env_session_id: "chat-1" });
    expect(err("sbr_cancel", { id: seeded.runId }, { sessionId: "chat-1" })).toContain("cannot cancel");
    const got = ok("sbr_env_get", { run_id: seeded.runId, env_rev: 0 }, { sessionId: "chat-1" });
    expect(got.env_session_id).toBe("env-1");
    expect(run(seeded.runId).env_session_id).toBe("env-1");
    expect(getSessionIndex("chat-1")).toBe(null);
    expect(err("sbr_env_get", { release: true }, ENV)).toContain("edited environment revision");
    ok("sbr_cancel", { id: seeded.runId }, { sessionId: "chat-1" });
  });
});

// ── sbr_env_upsert ──────────────────────────────────────────────────────────

describe("sbr_env_upsert", () => {
  let seeded: Seeded;
  beforeEach(() => {
    seeded = seedPanes();
    ok("sbr_env_get", { run_id: seeded.runId }, ENV);
  });

  it("names the field in every refusal", () => {
    expect(err("sbr_env_upsert", { nope: 1 }, ENV)).toContain("unknown argument nope");
    expect(err("sbr_env_upsert", { rooms: [{ id: "A", name: "A", x: 0, y: 0, w: 4, h: 4, colour: "red" }] }, ENV)).toContain(
      "unknown field rooms[0].colour",
    );
    expect(err("sbr_env_upsert", { rooms: [{ id: "A", name: "A", x: 0, y: 0, w: 4 }] }, ENV)).toContain(
      "rooms[0].h is required",
    );
    expect(err("sbr_env_upsert", { rooms: [{ id: "A b!", name: "A", x: 0, y: 0, w: 4, h: 4 }] }, ENV)).toContain(
      "rooms[0].id must be an id",
    );
    expect(err("sbr_env_upsert", { rooms: [{ id: "A", name: "A", x: 0, y: 0, w: 0, h: 4 }] }, ENV)).toContain(
      "rooms[0].w is 0",
    );
    expect(err("sbr_env_upsert", { walls: [{ id: "W", x1: 1, y1: 1, x2: 1, y2: 1 }] }, ENV)).toContain(
      "walls[0] has no length",
    );
    expect(err("sbr_env_upsert", { doors: [{ id: "D", kind: "gate", x1: 0, y1: 0, x2: 1, y2: 0 }] }, ENV)).toContain(
      "doors[0].kind must be one of door, hatch, window",
    );
  });

  it("refuses an item in a room the model does not hold, and a position of an unknown character", () => {
    ok("sbr_env_upsert", { rooms: [{ id: "A", name: "Airlock", x: 0, y: 0, w: 8, h: 9 }] }, ENV);
    expect(
      err("sbr_env_upsert", { items: [{ id: "L-1", name: "Locker", room: "Z", x: 1, y: 1, w: 1, d: 1, h: 1 }] }, ENV),
    ).toContain("names room 'Z', which is not in the model");
    expect(err("sbr_env_upsert", { positions: { "0": { ghost: { x: 1, y: 1 } } } }, ENV)).toContain(
      "positions[0] names character 'ghost'",
    );
  });

  it("refuses a pane key that is not a pane of the storyboard", () => {
    expect(err("sbr_env_upsert", { cameras: { "99": { x: 1, y: 1, yawDeg: 0 } } }, ENV)).toContain(
      "cameras has the key '99', which is not a pane index from 0 to 11",
    );
  });

  it("upserts by id, keeping the fields a later call leaves out", () => {
    ok(
      "sbr_env_upsert",
      {
        rooms: [{ id: "A", name: "Airlock A", x: 0, y: 0, w: 8, h: 9 }],
        items: [
          { id: "HV-03", name: "Valve", room: "A", x: 7.4, y: 4.1, w: 0.3, d: 0.3, h: 1.2, source: "manuscript p.38" },
        ],
      },
      ENV,
    );
    const moved = ok("sbr_env_upsert", { items: [{ id: "HV-03", y: 3.9 }] }, ENV);
    expect(moved.touched.items).toEqual(["HV-03"]);
    const got = ok("sbr_env_get", {}, ENV);
    const valve = got.env.items.find((i: any) => i.id === "HV-03");
    expect(valve.y).toBeCloseTo(3.9, 6);
    expect(valve.x).toBeCloseTo(7.4, 6);
    expect(valve.name).toBe("Valve");
    expect(valve.source).toBe("manuscript p.38");
    expect(got.env.items).toHaveLength(1);
    expect(got.env_rev).toBe(1);
    expect(got.env.committed).toBe(false);
  });

  it("removes entries and refuses to empty a room that still holds items", () => {
    ok(
      "sbr_env_upsert",
      {
        rooms: [{ id: "A", name: "Airlock A", x: 0, y: 0, w: 8, h: 9 }],
        items: [{ id: "L-1", name: "Locker", room: "A", x: 1, y: 1, w: 1, d: 1, h: 1 }],
        characters: [{ id: "mara", name: "Mara" }],
        positions: { "0": { mara: { x: 2, y: 2 } } },
      },
      ENV,
    );
    expect(err("sbr_env_upsert", { remove: { rooms: ["A"] } }, ENV)).toContain("still holds L-1");
    expect(err("sbr_env_upsert", { remove: { lamps: ["x"] } }, ENV)).toContain("unknown field remove.lamps");
    ok("sbr_env_upsert", { remove: { items: ["L-1"], characters: ["mara"] } }, ENV);
    const got = ok("sbr_env_get", {}, ENV);
    expect(got.env.items).toEqual([]);
    expect(got.env.characters).toEqual([]);
    // The positions of a removed character go with it, so the model stays
    // consistent.
    expect(got.env.positions["0"]).toEqual({});
  });

  it("gives a camera the mockup's lens defaults", () => {
    ok(
      "sbr_env_upsert",
      {
        rooms: [{ id: "A", name: "A", x: 0, y: 0, w: 8, h: 9 }],
        cameras: { "0": { x: 1, y: 1, yawDeg: 45 } },
      },
      ENV,
    );
    const camera = ok("sbr_env_get", {}, ENV).env.cameras["0"];
    expect(camera.z).toBeCloseTo(1.5, 6);
    expect(camera.pitchDeg).toBe(0);
    expect(camera.fovDeg).toBe(55);
    expect(camera.aspect).toBeCloseTo(400 / 240, 6);
  });
});

// ── Who may write what ──────────────────────────────────────────────────────

describe("the environment permissions", () => {
  it("refuses the orchestrator and a plain reviewer", () => {
    const seeded = seedPanes(["geospatial", "framing", "inventory"]);
    // The orchestrator may READ the model, but not edit it.
    ok("sbr_env_get", {}, ORC);
    expect(err("sbr_env_upsert", { rooms: [] }, ORC)).toContain("environment builder");
    expect(err("sbr_env_commit", {}, ORC)).toContain("only the environment builder can");

    buildMock(seeded);
    const reviewId = ok("sbr_phase", { phase: "review" }).review.id;
    const geo = { sessionId: "rev-geospatial-1" };
    ok("sbr_brief", { review_id: reviewId, role: "geospatial" }, geo);
    expect(err("sbr_env_upsert", { rooms: [] }, geo)).toContain("cannot edit the environment model");
  });

  it("lets the inventory reviewer write only its required list", () => {
    const seeded = seedPanes(["inventory"]);
    buildMock(seeded);
    const reviewId = ok("sbr_phase", { phase: "review" }).review.id;
    const inv = { sessionId: "rev-inventory-1" };
    ok("sbr_brief", { review_id: reviewId, role: "inventory" }, inv);

    expect(err("sbr_env_upsert", { items: [{ id: "X-1", name: "x", room: "O", x: 1, y: 1, w: 1, d: 1, h: 1 }] }, inv)).toContain(
      "may not write items",
    );
    expect(err("sbr_env_upsert", { remove: { items: ["T-1"] } }, inv)).toContain("unknown field remove.items");
    const wrote = ok(
      "sbr_env_upsert",
      { required: [{ id: "CL-1", name: "Wall clock", room: "O", w: 0.15, d: 0.5, h: 0.5, source: "manuscript p.41" }] },
      inv,
    );
    // Its list lands in the DRAFT, never in the revision it audits.
    expect(wrote.env_rev).toBe(2);
    expect(ok("sbr_env_get", { env_rev: 1 }, ENV).env.required).toEqual([]);
    expect(ok("sbr_env_get", { env_rev: 2 }, ENV).env.required[0].id).toBe("CL-1");
  });

  it("refuses the inventory reviewer that edited the revision it audits", () => {
    const seeded = seedPanes(["inventory"]);
    buildMock(seeded);
    const reviewId = ok("sbr_phase", { phase: "review" }).review.id;
    const inv = { sessionId: "rev-inventory-1" };
    ok("sbr_brief", { review_id: reviewId, role: "inventory" }, inv);
    // Plant this session in the audited revision's edit list.
    const r1 = getEnv(seeded.runId, 1)!;
    r1.edited_by = [...r1.edited_by, "rev-inventory-1"];
    putEnv(r1);
    expect(err("sbr_env_upsert", { required: [] }, inv)).toContain(
      "edited environment revision r1, which is the revision your review audits",
    );
  });

  it("refuses the session that built the model as an inventory reviewer", () => {
    const seeded = seedPanes(["inventory"]);
    buildMock(seeded);
    const reviewId = ok("sbr_phase", { phase: "review" }).review.id;
    // The environment builder cannot take a reviewer role at all…
    expect(err("sbr_brief", { review_id: reviewId, role: "inventory" }, ENV)).toContain(
      "one session reviews one role",
    );
  });
});

// ── sbr_env_commit ──────────────────────────────────────────────────────────

describe("sbr_env_commit", () => {
  it("refuses an empty draft and a model with no room", () => {
    const seeded = seedPanes();
    ok("sbr_env_get", { run_id: seeded.runId }, ENV);
    expect(err("sbr_env_commit", {}, ENV)).toContain("nothing to commit");
    ok("sbr_env_upsert", { characters: [{ id: "mara", name: "Mara" }] }, ENV);
    expect(err("sbr_env_commit", {}, ENV)).toContain("no room");
  });

  it("freezes the draft as a revision and records it on the run", () => {
    const seeded = seedPanes();
    const out = buildMock(seeded);
    expect(out.env_rev).toBe(1);
    expect(out.counts.rooms).toBe(4);
    expect(out.counts.walls).toBe(19);
    expect(out.counts.cameras).toBe(12);
    expect(out.counts.positions).toBe(24);
    expect(run(seeded.runId).env_rev).toBe(1);
    expect(getEnv(seeded.runId, 1)!.committed).toBe(true);
    // The engine ran on the commit and said what it found.
    expect(out.checks.problems).toBe(3);
    expect(out.checks.by_check).toEqual({ line_180: 1, route_wall: 1, sightline: 1 });
    expect(out.checks.missing).toEqual([]);
    // No review has frozen this revision yet, so nothing is recorded.
    expect(out.computed_findings).toBe(0);
  });

  it("starts the next draft from the revision in force", () => {
    const seeded = seedPanes();
    buildMock(seeded);
    ok("sbr_env_upsert", { items: [{ id: "CT-1", y: 6.4 }] }, ENV);
    const draft = ok("sbr_env_get", { env_rev: 2 }, ENV);
    expect(draft.env.committed).toBe(false);
    expect(draft.env.rooms).toHaveLength(4);
    expect(draft.env.items.find((i: any) => i.id === "CT-1").y).toBeCloseTo(6.4, 6);
    expect(ok("sbr_env_get", { env_rev: 1 }, ENV).env.items.find((i: any) => i.id === "CT-1").y).toBeCloseTo(6, 6);
  });
});

// ── Per-room splitting ──────────────────────────────────────────────────────

describe("a model too big for one document", () => {
  function bigItem(i: number, room: string): EnvItem {
    return {
      id: `I-${i}`,
      name: `Crate number ${i}`,
      room,
      x: i % 30,
      y: i % 20,
      w: 1,
      d: 1,
      h: 1,
      rotationDeg: 0,
      source: "manuscript p.41 ¶3, reference sheet SET-04 r2, measured on the plan".repeat(3),
      provisional: false,
      positionsByPane: null,
    };
  }

  it("splits the items per room and reads them back joined", () => {
    const store = docStore();
    setHandlers(store.handlers);
    const model = emptyEnv("r-big", 1, AT);
    model.rooms = [
      { id: "A", name: "A", x: 0, y: 0, w: 30, h: 20, level: 0 },
      { id: "B", name: "B", x: 40, y: 0, w: 30, h: 20, level: 0 },
    ];
    for (let i = 0; i < 900; i++) model.items.push(bigItem(i, i % 2 ? "A" : "B"));
    putEnv(model);

    const keys = Object.keys(store.docs).filter((k) => k.startsWith("env/"));
    expect(keys.sort()).toEqual(["env/r-big:1", "env/r-big:1:A", "env/r-big:1:B"]);
    expect((store.docs["env/r-big:1"] as any).items).toEqual([]);
    expect((store.docs["env/r-big:1"] as any).split_rooms).toEqual(["A", "B"]);

    const back = getEnv("r-big", 1)!;
    expect(back.items).toHaveLength(900);
    expect(back.items.filter((i) => i.room === "A")).toHaveLength(450);
    expect(back.split_rooms).toEqual(["A", "B"]);
  });

  it("keeps a small model in one document", () => {
    const store = docStore();
    setHandlers(store.handlers);
    const model = emptyEnv("r-small", 1, AT);
    model.rooms = [{ id: "A", name: "A", x: 0, y: 0, w: 4, h: 4, level: 0 }];
    model.items = [bigItem(1, "A")];
    putEnv(model);
    expect(Object.keys(store.docs).filter((k) => k.startsWith("env/"))).toEqual(["env/r-small:1"]);
    expect(getEnv("r-small", 1)!.items).toHaveLength(1);
  });

  it("names the limit when one room alone will not fit", () => {
    setHandlers(docStore().handlers);
    const model = emptyEnv("r-huge", 1, AT);
    model.rooms = [{ id: "A", name: "A", x: 0, y: 0, w: 30, h: 20, level: 0 }];
    for (let i = 0; i < 2000; i++) model.items.push(bigItem(i, "A"));
    expect(() => putEnv(model)).toThrowError(/over the 250000-byte document limit/);
  });
});

// ── Computed findings ───────────────────────────────────────────────────────

describe("the computed findings", () => {
  it("are written when the review starts, once per fact", () => {
    const seeded = seedPanes(["geospatial", "framing"]);
    buildMock(seeded);
    const reviewId = ok("sbr_phase", { phase: "review" }).review.id as string;

    const first = computed(seeded.runId, reviewId);
    expect(first).toHaveLength(3);
    expect(first.every((f) => f.ledger_id.startsWith("SB-F"))).toBe(true);
    expect(first.every((f) => !!f.computed_id)).toBe(true);
    expect(first.map((f) => `${f.role}:${f.pane}`).sort()).toEqual([
      "geospatial:1",
      "geospatial:6",
      "geospatial:7",
    ]);
    const route = first.find((f) => f.pane === 7)!;
    expect(route.severity).toBe("BLOCKER");
    expect(route.wall_id).toBe("W-12");
    expect(route.map_pin![0]).toBeCloseTo(20, 6);
    expect(route.computed_id).toBe("route_wall:7:ilo:W-12");
    expect(run(seeded.runId).open_findings).toBe(3);
    expect(Object.keys(getLedger(seeded.runId).entries)).toHaveLength(3);

    // Another tick (any tool call or page read) runs the engine again; the
    // same facts must not open a second ledger id.
    ok("sbr_phase", { phase: "review", note: "waiting" });
    expect(computed(seeded.runId, reviewId)).toHaveLength(3);
    expect(Object.keys(getLedger(seeded.runId).entries)).toHaveLength(3);

    // The findings are counted against the role, but they are NOT pane
    // results: every pane is still waiting for the reviewer.
    const review = getReview(seeded.runId, reviewId)!;
    expect(review.roles.geospatial.findings).toBe(3);
    expect(review.roles.geospatial.panes["7"]).toBe("pending");
    expect(review.roles.framing.findings).toBe(0);
  });

  it("are not opened again once somebody found one to be no problem and the plan says the same", () => {
    const seeded = seedPanes(["geospatial", "framing"]);
    buildMock(seeded);
    const review = getReview(seeded.runId, ok("sbr_phase", { phase: "review" }).review.id)!;
    const e = Object.values(getLedger(seeded.runId).entries).find((x) => x.pane === 6)!;
    saveLedgerEntry(seeded.runId, { ...e, status: "resolved-by-evidence" });
    const again = recordComputedFindings(run(seeded.runId), { ...review, id: "rvsecond" });
    expect(again.map((f) => f.pane).sort()).toEqual([1, 7]);
    expect(getLedger(seeded.runId).entries[e.id].status).toBe("resolved-by-evidence");
  });

  it("leaves every pane pending, so a role cannot finish without checking", () => {
    const seeded = seedPanes(["geospatial"]);
    buildMock(seeded);
    const reviewId = ok("sbr_phase", { phase: "review" }).review.id;
    const geo = { sessionId: "rev-geospatial-1" };
    const brief = ok("sbr_brief", { review_id: reviewId, role: "geospatial" }, geo);
    expect(brief.panes.every((p: any) => p.status === "pending")).toBe(true);
    // One report is not enough while panes are unchecked.
    ok("sbr_report", { review_id: reviewId, data: { note: "confirmed the three computed results" } }, geo);
    const after = ok("sbr_brief", { review_id: reviewId, role: "geospatial" }, geo);
    expect(after.panes.filter((p: any) => p.status === "pending")).toHaveLength(12);
  });

  it("carries the computed results in the brief for geospatial, framing and shot grammar", () => {
    const seeded = seedPanes(["geospatial", "framing", "shot_grammar", "dialogue"]);
    buildMock(seeded);
    const reviewId = ok("sbr_phase", { phase: "review" }).review.id;

    const geo = ok("sbr_brief", { review_id: reviewId, role: "geospatial" }, { sessionId: "g1" }).geo;
    expect(geo.available).toBe(true);
    expect(geo.env_rev).toBe(1);
    expect(geo.problems).toBe(3);
    expect(geo.checks.some((c: any) => c.check === "route_wall" && !c.ok)).toBe(true);
    expect(geo.note).toContain("ALREADY recorded");

    const framing = ok("sbr_brief", { review_id: reviewId, role: "framing" }, { sessionId: "f1" }).geo;
    expect(framing.problems).toBe(0);
    expect(framing.expected_shot["4"]).toBe("MS");
    expect(framing.checks.every((c: any) => c.role === "framing")).toBe(true);

    const grammar = ok("sbr_brief", { review_id: reviewId, role: "shot_grammar" }, { sessionId: "s1g" }).geo;
    expect(grammar.note).toContain("for your information");
    expect(grammar.checks.every((c: any) => ["line_180", "expected_shot"].includes(c.check))).toBe(true);

    const dialogue = ok("sbr_brief", { review_id: reviewId, role: "dialogue" }, { sessionId: "d1" }).geo;
    expect(dialogue).toBe(null);
  });

  it("says plainly that there are no computed results without a model", () => {
    const seeded = seedPanes(["geospatial"]);
    const reviewId = ok("sbr_phase", { phase: "review" }).review.id as string;
    const brief = ok("sbr_brief", { review_id: reviewId, role: "geospatial" }, { sessionId: "g1" });
    expect(brief.geo.available).toBe(false);
    expect(brief.geo.note).toContain("No environment model has been committed");
    expect(computed(seeded.runId, reviewId)).toHaveLength(0);
  });

  it("compares the drawn shot size and angle once the framing reviewer reports them", () => {
    const seeded = seedPanes(["framing"]);
    buildMock(seeded);
    const reviewId = ok("sbr_phase", { phase: "review" }).review.id as string;
    const f1 = { sessionId: "rev-framing-1" };
    ok("sbr_brief", { review_id: reviewId, role: "framing" }, f1);
    expect(computed(seeded.runId, reviewId)).toHaveLength(0);

    ok(
      "sbr_report",
      {
        review_id: reviewId,
        data: {
          panes: [
            { pane: 4, shot: "CU", angle: "eye" },
            { pane: 8, angle: "low" },
          ],
        },
      },
      f1,
    );
    const after = computed(seeded.runId, reviewId);
    expect(after).toHaveLength(2);
    expect(after.find((f) => f.pane === 4)!.message).toContain("a MS is expected");
    expect(after.find((f) => f.pane === 8)!.message).toContain("eye angle is expected");
    expect(after.every((f) => f.role === "framing")).toBe(true);

    // Reporting again does not duplicate them.
    ok("sbr_report", { review_id: reviewId, data: { headline: "done" } }, f1);
    expect(computed(seeded.runId, reviewId)).toHaveLength(2);
  });
});

// ── sbr_geo_checks ──────────────────────────────────────────────────────────

describe("sbr_geo_checks", () => {
  it("answers for a pane range and refuses the roles it is not for", () => {
    const seeded = seedPanes(["geospatial", "framing", "dialogue"]);
    buildMock(seeded);
    const reviewId = ok("sbr_phase", { phase: "review" }).review.id;
    const geo = { sessionId: "rev-geospatial-1" };
    ok("sbr_brief", { review_id: reviewId, role: "geospatial" }, geo);

    const all = ok("sbr_geo_checks", {}, geo);
    expect(all.from).toBe(0);
    expect(all.to).toBe(11);
    expect(all.problems).toBe(3);
    expect(all.env_rev).toBe(1);

    const one = ok("sbr_geo_checks", { pane: 7 }, geo);
    expect(one.from).toBe(7);
    expect(one.checks.every((c: any) => c.pane === 7)).toBe(true);
    expect(one.problems).toBe(1);

    const range = ok("sbr_geo_checks", { from: 2, to: 5 }, geo);
    expect(range.problems).toBe(0);
    expect(err("sbr_geo_checks", { from: 5, to: 2 }, geo)).toContain("is before from");

    const dia = { sessionId: "rev-dialogue-1" };
    ok("sbr_brief", { review_id: reviewId, role: "dialogue" }, dia);
    expect(err("sbr_geo_checks", {}, dia)).toContain("cannot read the computed geometry checks");
    expect(err("sbr_geo_checks", { run_id: seeded.runId }, { sessionId: "stranger" })).toContain(
      "not one of them",
    );
  });
});

// ── The scope the model narrows ─────────────────────────────────────────────

describe("the change scope with a model", () => {
  it("stops a touched set state at the pane that gives it a new value", () => {
    const seeded = seedPanes(["geospatial"]);
    ok("sbr_env_get", { run_id: seeded.runId }, ENV);
    ok(
      "sbr_env_upsert",
      {
        rooms: [{ id: "A", name: "A", x: 0, y: 0, w: 30, h: 20 }],
        set_states: [{ id: "hatch", label: "Hatch D-2", valuesByPane: { "2": "open", "6": "closed" } }],
      },
      ENV,
    );
    ok("sbr_env_commit", {}, ENV);
    const out = ok("sbr_submit_change", { summary: "re-opened the hatch", panes: [2], set_states: ["hatch"] });
    // Panes 2 ± 1, plus 3, 4 and 5 where the value persists; pane 6 gives it
    // a new value, so the scope stops there.
    expect(out.review.scope).toEqual([1, 2, 3, 4, 5]);
  });

  it("widens to the end of the storyboard without a model", () => {
    const seeded = seedPanes(["geospatial"]);
    expect(run(seeded.runId).env_rev).toBe(0);
    const out = ok("sbr_submit_change", { summary: "moved the cart", panes: [2], set_states: ["hatch"] });
    expect(out.review.scope).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
});

// ── The page's answers ────────────────────────────────────────────────────

function get(path: string, query = ""): { status: number; json: any } {
  const out = JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}${path}`, query }));
  return { status: out.payload.status, json: JSON.parse(out.payload.body) };
}

describe("the page's environment data", () => {
  it("carries the model and the per-pane computed checks of the shown review", () => {
    const seeded = seedPanes(["geospatial", "framing"]);
    buildMock(seeded);
    ok("sbr_phase", { phase: "review" });

    const { status, json } = get("/run", `id=${seeded.runId}`);
    expect(status).toBe(200);
    expect(json.env_rev).toBe(1);
    expect(json.env.committed).toBe(true);
    expect(json.env.rooms).toHaveLength(4);
    expect(json.env.walls).toHaveLength(19);
    expect(json.env.counts.cameras).toBe(12);
    expect(json.env.set_states).toEqual([]);
    expect(json.geo.env_rev).toBe(1);
    expect(json.geo.problems).toBe(3);
    expect(json.geo.expected_shot["4"]).toBe("MS");
    expect(Object.keys(json.geo.by_pane).length).toBe(12);
    expect(json.geo.by_pane["7"].some((c: any) => c.check === "route_wall" && !c.ok)).toBe(true);
  });

  it("has no model and no checks before the first commit", () => {
    const seeded = seedPanes(["geospatial"]);
    const { json } = get("/run", `id=${seeded.runId}`);
    expect(json.env).toBe(null);
    expect(json.env_rev).toBe(0);
    expect(json.geo).toBe(null);
  });

  it("opens one revision on its own through GET env", () => {
    const seeded = seedPanes(["geospatial"]);
    buildMock(seeded);
    ok("sbr_env_upsert", { items: [{ id: "CT-1", y: 6.4 }] }, ENV);

    const latest = get("/env", `id=${seeded.runId}`);
    expect(latest.status).toBe(200);
    expect(latest.json.env_rev).toBe(1);
    expect(latest.json.committed_rev).toBe(1);
    expect(latest.json.draft_rev).toBe(2);
    expect(latest.json.panes).toHaveLength(12);
    expect(latest.json.geo.problems).toBe(3);

    const draft = get("/env", `id=${seeded.runId}&rev=2`);
    expect(draft.json.env.committed).toBe(false);
    expect(draft.json.env.items.find((i: any) => i.id === "CT-1").y).toBeCloseTo(6.4, 6);

    const none = get("/env", `id=${seeded.runId}&rev=0`);
    expect(none.json.env).toBe(null);
    expect(none.json.geo).toBe(null);

    const missing = get("/env", `id=${seeded.runId}&rev=7`);
    expect(missing.status).toBe(400);
    expect(missing.json.error).toContain("does not exist");
  });
});
