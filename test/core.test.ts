// Core reviewers first, and the room emptied between rounds (src/core.ts,
// src/room.ts `clearRoom`; 1.23.0), through the real dispatch.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetChecks } from "../src/autopilot";
import { coreApproved, coreOnly, workable } from "../src/core";
import { getLedgerEntry, ledgerLite, saveLedgerEntry } from "../src/records";
import { channelPosts, roomSystemPost, roomView } from "../src/room";
import { listReviews } from "../src/store";
import { type Auto, BOX, ended, expireWindow, ok, reviewAs, run, seedAuto, timer, triage } from "./autoSeed";

beforeEach(() => {
  forgetChecks();
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
});
afterEach(() => void vi.useRealTimers());

const ROLES = ["anatomy", "character", "environment", "geospatial", "framing"];
const seed = () => seedAuto({ roles: ROLES, settings: { core_first: true } });
const reviews = (s: Auto) => listReviews(run(s.runId));
const newest = (s: Auto) => reviews(s)[reviews(s).length - 1];
const roles = (s: Auto) => Object.keys(newest(s).roles);

/// The finding is settled, as its originator or the arbiter would.
function settle(s: Auto, id: string): void {
  const e = getLedgerEntry(s.runId, id)!;
  e.status = "fixed";
  e.pending_resolution = null;
  saveLedgerEntry(s.runId, e);
}

function core(s: Auto, id: string, tag: string, anatomy = {}): void {
  reviewAs(id, "anatomy", { sessionId: `a-${tag}` }, anatomy);
  reviewAs(id, "environment", { sessionId: `e-${tag}` });
  reviewAs(id, "geospatial", { sessionId: `g-${tag}` });
}

describe("core reviewers first", () => {
  it("starts round 1 with anatomy, environment and geospatial alone, and the others once those are clear", () => {
    const s = seed();
    expect(newest(s)).toMatchObject({ kind: "full", stage: "core" });
    expect(roles(s)).toEqual(["anatomy", "environment", "geospatial"]);
    core(s, s.reviewId, "1");
    timer();
    const rest = newest(s);
    expect(rest).toMatchObject({ kind: "change", stage: "rest", status: "running", scope: [0, 1, 2, 3, 4, 5, 6] });
    expect(roles(s)).toEqual(["character", "framing"]);
    expect(s.host.sent.some((m) => m.text.includes(rest.id) && m.text.includes("role framing"))).toBe(true);

    // Both clear: one last review with everybody, and the run closes.
    reviewAs(rest.id, "character", { sessionId: "c-1" });
    reviewAs(rest.id, "framing", { sessionId: "f-1" });
    timer();
    expect(run(s.runId).later_panes).toEqual([]);
    expect(newest(s).kind).toBe("final");
    expect(roles(s)).toEqual(ROLES);
    core(s, newest(s).id, "2");
    reviewAs(newest(s).id, "character", { sessionId: "c-2" });
    reviewAs(newest(s).id, "framing", { sessionId: "f-2" });
    timer();
    expect(run(s.runId)).toMatchObject({ status: "closed", outcome: "clear" });
  });

  it("keeps the others out while a core finding is open, and works on core findings only", () => {
    const s = seed();
    core(s, s.reviewId, "1", { 2: [{ message: "Thumb on the wrong side", box: BOX }] });
    timer();
    expect(newest(s).id).toBe(s.reviewId);
    expect(coreApproved(run(s.runId))).toBe(false);
    expect(coreOnly(run(s.runId))).toBe(true);
    const rows = ledgerLite(s.runId);
    expect(workable(run(s.runId), [...rows, { ...rows[0], id: "SB-F900", role: "framing" }]).map((e) => e.id)).toEqual([rows[0].id]);
    expect(run(s.runId).later_panes).toHaveLength(7);

    // A changed pane goes past the core reviewers again.
    ok("sbr_submit_change", { run_id: s.runId, summary: "Hand redrawn", panes: [2], ledger_ids: [rows[0].id] });
    settle(s, rows[0].id);
    expireWindow(s, newest(s).id);
    const seen = reviews(s).filter((r) => r.status === "running");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: "change", stage: "core" });
    expect(Object.keys(seen[0].roles)).toEqual(["anatomy", "environment", "geospatial"]);
  });

  it("has the others look once before it closes when the core findings cannot be fixed", () => {
    const s = seedAuto({ roles: ROLES, fixModel: null, settings: { core_first: true } });
    core(s, s.reviewId, "1", { 2: [{ message: "Thumb on the wrong side", box: BOX }] });
    triage(s, s.reviewId, { sessionId: "fr-1" }, () => ({ status: "open" }));
    ended("fr-1");
    timer();
    const rest = newest(s);
    expect(run(s.runId)).toMatchObject({ status: "reviewing", closing: { others_review_id: rest.id } });
    expect(rest).toMatchObject({ kind: "change", stage: "rest", status: "running", scope: [0, 1, 2, 3, 4, 5, 6] });
    expect(roles(s)).toEqual(["character", "framing"]);
    // What they find is reported, not worked, and they are not asked twice.
    reviewAs(rest.id, "character", { sessionId: "c-1" }, { 3: [{ message: "Her jacket has another collar", box: BOX }] });
    reviewAs(rest.id, "framing", { sessionId: "f-1" });
    timer();
    expect(run(s.runId)).toMatchObject({ status: "closed", outcome: "closed_with_open_findings", open_findings: 2, later_panes: [] });
    expect(newest(s).id).toBe(rest.id);
  });

  it("lets the others look once the last core finding is settled", () => {
    const s = seed();
    core(s, s.reviewId, "1", { 2: [{ message: "Thumb on the wrong side", box: BOX }] });
    settle(s, ledgerLite(s.runId)[0].id);
    timer();
    expect(newest(s)).toMatchObject({ stage: "rest", status: "running" });
  });

  it("has everybody look at once with core_first false", () => {
    const s = seedAuto({ roles: ROLES });
    expect(newest(s).stage).toBeUndefined();
    expect(roles(s)).toEqual(ROLES);
  });
});

describe("the room between rounds", () => {
  it("is emptied when a new round starts, keeps what is still argued, and goes on counting", () => {
    const s = seed();
    core(s, s.reviewId, "1", { 2: [{ message: "Thumb on the wrong side", box: BOX }] });
    const id = ledgerLite(s.runId)[0].id;
    roomSystemPost(run(s.runId), "general", "old talk");
    roomSystemPost(run(s.runId), id, "old argument");
    const n = channelPosts(s.runId, "general").slice(-1)[0].n;
    vi.setSystemTime(Date.now() + 1000);
    settle(s, id);
    vi.setSystemTime(Date.now() + 1000);
    // The others' review belongs to the same round: nothing goes yet.
    timer();
    expect(newest(s).stage).toBe("rest");
    expect(channelPosts(s.runId, "general")).not.toHaveLength(0);
    reviewAs(newest(s).id, "character", { sessionId: "c-1" });
    reviewAs(newest(s).id, "framing", { sessionId: "f-1" });
    vi.setSystemTime(Date.now() + 1000);
    timer();
    timer();
    expect(newest(s).kind).toBe("final");
    expect(channelPosts(s.runId, "general")).toEqual([]);
    expect(channelPosts(s.runId, id)).toEqual([]);
    expect((roomView(run(s.runId)).channels as any[]).map((c) => [c.id, c.count, c.unread])).toEqual([["general", 0, 0]]);
    expect(run(s.runId).room_clear).toBeNull();
    expect(roomSystemPost(run(s.runId), "general", "new talk")!.n).toBe(n + 1);
    expect((roomView(run(s.runId)).channels as any[])[0]).toMatchObject({ count: 1, unread: 1 });
  });
});
