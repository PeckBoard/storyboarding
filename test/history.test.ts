// Example pictures (src/examples.ts), the pane history (src/history.ts) and the
// storyboard guide (src/ask.ts), driven through the tools and page routes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetChecks } from "../src/autopilot";
import { openCases } from "../src/arbiter";
import { exampleOf } from "../src/examples";
import { getRound, listRounds } from "../src/fixdesk";
import { getLedgerEntry, ledgerLite } from "../src/records";
import { dispatch } from "../src/lib";
import { getPanes, getReview, getSessionIndex, putEnv, putReview, putRun } from "../src/store";
import { type EnvModel, emptyEnv } from "../src/types";
// @ts-ignore — plain JS module
import { statusOf, whyOf } from "../page/history.js";
import { type Auto, BOX, FIX_MODEL, HAND_POSE, USER, arbitrate, ended, err, get, ok, png, post, reviewAs, run, seedAuto, timer, triage } from "./autoSeed";

beforeEach(() => {
  forgetChecks();
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
});
afterEach(() => void vi.useRealTimers());

function room(runId: string): EnvModel {
  return {
    ...emptyEnv(runId, 1, "2026-12-27T00:00:00.000Z"),
    committed: true,
    rooms: [{ id: "R", name: "Waking", x: 0, y: 0, w: 8, h: 8, level: 0 }],
    items: [{ id: "SLAB", name: "White slab", room: "R", x: 4.6, y: 0.9, w: 2.2, d: 1, h: 0.95, rotationDeg: 0, source: "S1", provisional: false, positionsByPane: null }],
    characters: [{ id: "ALEX", name: "Alex", heightM: 1.68, colour: "#61B6E4" }],
    positions: { "3": { ALEX: { x: 4.6, y: 0.9, facingDeg: 0, posture: "lying" } }, "4": { ALEX: { x: 4.6, y: 0.9, facingDeg: 0 } } },
    cameras: { "3": { x: 4.8, y: 5.8, z: 1.95, yawDeg: 267, pitchDeg: -20, fovDeg: 60, aspect: 1.778 }, "4": { x: 5.8, y: 5.8, z: 1.95, yawDeg: 260, pitchDeg: -20, fovDeg: 60, aspect: 1.778 } },
  } as unknown as EnvModel;
}

const SET = { kind: "set", note: "Alex lies on the slab" };
const F = (message: string) => ({ severity: "MAJOR", message, fix: "fix it", box: BOX });

function reviewing(roles = ["anatomy", "environment"]): Auto {
  const s = seedAuto({ fixModel: null, roles });
  putEnv(room(s.runId));
  putRun({ ...run(s.runId), env_rev: 1 } as any);
  return s;
}

describe("example pictures", () => {
  it("refuses a finding without one, saves nothing, and takes it with one", () => {
    const s = reviewing();
    const env = { sessionId: "r-e" };
    const brief = ok("sbr_brief", { review_id: s.reviewId, role: "environment" }, env);
    expect(JSON.stringify(brief)).toContain("EVERY finding carries an `example`");
    const none = err("sbr_finding", { pane: 3, ...F("Alex is in the slab"), example: null }, env);
    expect(none).toContain("example is required, and nothing was saved");
    expect(ledgerLite(s.runId)).toHaveLength(0);
    expect(err("sbr_finding", { pane: 3, ...F("x"), example: { kind: "words", note: "n", words: "on it" } }, env)).toContain("words show an artist nothing");
    expect(err("sbr_finding", { pane: 3, ...F("x"), example: { kind: "picture", note: "n", pane: 3 } }, env)).toContain("the same pane is no example");
    expect(err("sbr_finding", { pane: 3, ...F("x"), example: { kind: "picture", note: "n", file: "other/x.png" } }, env)).toContain("must be a reference of the run");
    expect(err("sbr_finding", { pane: 0, ...F("x"), example: SET }, env)).toContain("has no camera");
    expect(ledgerLite(s.runId)).toHaveLength(0);

    const r = ok("sbr_finding", { pane: 3, ...F("Alex is in the slab"), example: { ...SET, positions: { ALEX: { posture: "lying", facingDeg: 180 } } } }, env);
    expect(r._image_mime).toBe("image/png");
    const id = r.finding.ledger_id;
    const seen = ok("sbr_example", { ledger_id: id }, env);
    expect(seen).toMatchObject({ kind: "set", note: SET.note, pane: 3 });
    expect(seen.left_to_right.map((o: any) => o.id)).toContain("ALEX");
    // Another picture for the same finding replaces it.
    ok("sbr_finding", { pane: 3, ...F("Alex is in the slab"), example: { kind: "picture", note: "as there", pane: 4, box: [0.1, 0.2, 0.3, 0.4] } }, env);
    const now = ok("sbr_example", { ledger_id: id }, env);
    expect(now).toMatchObject({ kind: "picture", of: "S4-05", box: [0.1, 0.2, 0.3, 0.4] });
    expect(ledgerLite(s.runId)).toHaveLength(1);

    // The same problem on the next pane: the plan as THAT camera sees it.
    ok("sbr_finding", { pane: 3, ...F("Door is open"), example: { ...SET, camera: { yawDeg: 250 } } }, env);
    const door = ledgerLite(s.runId).find((e) => e.message === "Door is open")!;
    const linked = ok("sbr_sweep", { finding_id: door.id, pane: 4, same: true, box: BOX }, env).linked_ledger_id;
    expect(exampleOf(run(s.runId), getLedgerEntry(s.runId, linked)!)).toMatchObject({ kind: "set", pane: 4, from: door.id });
    expect(exampleOf(run(s.runId), getLedgerEntry(s.runId, linked)!)!.camera).toBeUndefined();
  });

  it("takes a pose from the anatomy reviewer only, and only one that is possible", () => {
    const s = reviewing();
    ok("sbr_brief", { review_id: s.reviewId, role: "environment" }, { sessionId: "r-e" });
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, { sessionId: "r-a" });
    const pose = { kind: "pose", note: "thumb on the left", ...HAND_POSE };
    expect(err("sbr_finding", { pane: 1, ...F("Thumb"), example: pose }, { sessionId: "r-e" })).toContain("a pose goes with an anatomy finding");
    const long = { ...pose, figures: [{ height: 1, joints: { r_shoulder: [0.4, 0.4], r_elbow: [0.4, 0.57], r_wrist: [0.4, 0.95] }, parts: ["r_arm"] }] };
    expect(err("sbr_finding", { pane: 1, ...F("Arm"), example: long }, { sessionId: "r-a" })).toContain("longer than it can be");
    const r = ok("sbr_finding", { pane: 1, ...F("Thumb"), example: pose }, { sessionId: "r-a" });
    expect(ok("sbr_example", { ledger_id: r.finding.ledger_id }, { sessionId: "r-a" }).kind).toBe("pose");
  });

  it("asks nothing of a review that began before the update", () => {
    const s = reviewing();
    const { examples: _x, ...old } = getReview(s.runId, s.reviewId)! as any;
    putReview(old);
    const brief = ok("sbr_brief", { review_id: s.reviewId, role: "environment" }, { sessionId: "r-e" });
    expect(JSON.stringify(brief)).not.toContain("EVERY finding carries");
    ok("sbr_finding", { pane: 3, ...F("Alex is in the slab"), example: null }, { sessionId: "r-e" });
    expect(ledgerLite(s.runId)).toHaveLength(1);
  });
});

/// A closed run whose pane 1 (a small lamp) is open again with more rounds.
function fixing(): Auto {
  const s = seedAuto({ fixModel: null, roles: ["anatomy", "environment"] });
  reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Thumb on the wrong side", box: BOX }] });
  reviewAs(s.reviewId, "environment", { sessionId: "r-e" }, { 3: [{ message: "Lamp is lit", box: BOX }] });
  triage(s, s.reviewId, { sessionId: "fr-1" }, () => ({ status: "open" }));
  ended("fr-1");
  expect(run(s.runId).status).toBe("closed");
  const r = run(s.runId);
  putEnv(room(s.runId));
  putRun({ ...r, env_rev: 1, converter: "ffmpeg", settings: { ...r.settings, fix_model: FIX_MODEL } } as any);
  vi.setSystemTime(Date.now() + 60_000);
  const dry = ok("sbr_resume", { run_id: s.runId, more_rounds: 2 }, USER);
  ok("sbr_resume", { run_id: s.runId, more_rounds: 2, dry_run: false, confirm: dry.confirm }, USER);
  timer();
  if (openCases(run(s.runId)).length) arbitrate(s, () => ({ decision: "drawing" }));
  return s;
}

/// The desk hands an image in for its current ticket.
function propose(s: Auto, salt: string): string {
  const round = getRound(s.runId, s.reviewId)!;
  const t = round.tickets.find((x) => x.id === round.current)!;
  const sid = { sessionId: round.session_id! };
  if (t.kind === "limb") ok("sbr_pose", { ticket_id: t.id, ...HAND_POSE }, sid);
  const path = `.storyboards/${s.runId}/fixes/${t.id}.png`;
  s.host.files[path] = png(100, 80, salt);
  vi.setSystemTime(Date.now() + 60_000);
  ok("sbr_fix_proposed", { ticket_id: t.id, path }, sid);
  ended(sid);
  return t.id;
}

describe("the pane history", () => {
  it("lists every image of a pane, why it was accepted or rejected, and shows each", () => {
    const s = fixing();
    const brief = s.host.sent.map((m) => m.text).find((t) => t.includes("BODY PART"))!;
    expect(brief).toBeDefined();
    const first = propose(s, "one");
    arbitrate(s, () => ({ decision: "reject", reason: "The thumb is still on the right." }));
    propose(s, "lamp"); // pane 3 was next in the queue
    arbitrate(s, () => ({ decision: "accept", reason: "The lamp is off in the new image, as the shot row has it." }));
    const second = propose(s, "two");
    arbitrate(s, () => ({ decision: "accept", reason: "The thumb is on the left now." }));

    const h = get("/history", `id=${s.runId}&pane=1`);
    expect(h.label).toBe("S4-02");
    expect(h.versions.map((v: any) => [v.n, v.status, v.current, v.ticket_id])).toEqual([[1, "first", false, null], [2, "rejected", false, first], [3, "accepted", true, second]]);
    expect(h.versions[1]).toMatchObject({ by: "arbiter", reason: "The thumb is still on the right.", expected: true, redrawn_guide: false });
    expect(h.versions[2].before).toBe(h.versions[0].sha);
    expect(h.findings).toMatchObject([{ status: "fixed", example: "picture", asked_in: [2, 3] }]);
    const g = get("/guide", `id=${s.runId}&ticket=${first}`);
    expect([g.mime, g.base64.slice(0, 5)]).toEqual(["image/png", "iVBOR"]);
    expect(get("/guide", `id=${s.runId}&ledger=${h.findings[0].ledger_id}`)).toMatchObject({ kind: "picture", of: "S4-01" });
    // Another pane's tickets are not its own.
    expect(get("/history", `id=${s.runId}&pane=2`)).toMatchObject({ versions: [{ status: "first", current: true }], findings: [] });
    expect(statusOf(h.versions[2])).toEqual(["ok", "Current"]);
    expect(whyOf(h.versions[0], h.versions)).toBe("Made from the shot row.");

    // The same for a session, with the pictures.
    const list = ok("sbr_history", { run_id: s.runId, pane: 1 }, USER);
    expect(list.versions).toHaveLength(3);
    expect(ok("sbr_history", { run_id: s.runId, pane: 1, version: 2 }, USER)._image_base64).toBe(png(100, 80, "one"));
    expect(ok("sbr_history", { run_id: s.runId, pane: 1, version: 2, picture: "expected" }, USER)._image_mime).toBe("image/png");
    s.host.files[`.storyboards/${s.runId}/guides/${first}-plate.png`] = png(10, 10, "plate");
    expect(ok("sbr_history", { run_id: s.runId, pane: 1, version: 2, picture: "given" }, USER).file).toContain("-plate.png");
    expect(err("sbr_history", { run_id: s.runId, pane: 1, version: 1, picture: "given" }, USER)).toContain("not from a guide");
    expect(getSessionIndex(USER.sessionId)).toBeNull();
  });
});

describe("choosing a version", () => {
  it("makes the owner's version the drawing, settles what it was asked to fix, and goes back", () => {
    const s = fixing();
    const first = propose(s, "one");
    arbitrate(s, () => ({ decision: "reject", reason: "The blanket covers the upper arm of the figure." }));
    const h = get("/history", `id=${s.runId}&pane=1`);
    const [v1, v2] = h.versions;
    expect([v2.ticket_id, v2.status, v1.current, h.can_choose]).toEqual([first, "rejected", true, false]);
    const use = (v: any, more: object = {}) => post("/version/use", { id: s.runId, pane: 1, version: v.n, sha: v.sha, ...more });
    expect(use(v2).json.error).toContain("working right now");
    putRun({ ...run(s.runId), status: "closed" } as any);
    expect(use(v2, { sha: "other" }).json.error).toContain("have changed");
    expect(use(v1).json.error).toContain("current drawing already");

    const rev = run(s.runId).sb_rev;
    const id = v2.asks[0].ledger_id;
    const done = use(v2).json;
    expect(done).toMatchObject({ label: "S4-02", version: 2, sb_rev: rev + 1, fixed: [id], reopened: [] });
    expect(run(s.runId)).toMatchObject({ status: "closed", sb_rev: rev + 1, open_findings: done.open_findings });
    expect(getPanes(s.runId, rev + 1)[1]).toMatchObject({ image: v2.sha, image_path: v2.path, label: "S4-02" });
    expect(getPanes(s.runId, rev + 1)[2]).toEqual(getPanes(s.runId, rev)[2]);
    expect(getLedgerEntry(s.runId, id)).toMatchObject({ status: "fixed", settled: { kind: "owner" } });
    const now = get("/history", `id=${s.runId}&pane=1`);
    expect(now.versions.map((v: any) => [v.current, !!v.chosen])).toEqual([[false, false], [true, true]]);
    expect(whyOf(now.versions[1], now.versions)).toBe("You chose this version. The arbiter had said: The blanket covers the upper arm of the figure.");
    expect(ok("sbr_files", { run_id: s.runId }, USER).files["S4-02"]).toBe(v2.path);

    // Back again: what the choice had settled is open as before.
    expect(use(v1).json).toMatchObject({ version: 1, sb_rev: rev + 2, fixed: [], reopened: [id] });
    expect(getLedgerEntry(s.runId, id)!.status).toBe("open");
    expect(get("/history", `id=${s.runId}&pane=1`).versions[0]).toMatchObject({ current: true });
    // Only the signed-in owner.
    const anon = JSON.parse(dispatch("http.request.authed", { method: "POST", path: "/api/plugin-ui/storyboarding/version/use", query: "", body: "{}", user: { id: "u1", session_id: "s9" } }));
    expect(anon.payload.status).toBe(401);
  });
});

describe("the storyboard guide", () => {
  it("opens one chat per run, also on a closed one, and is never part of the run", () => {
    const s = fixing();
    putRun({ ...run(s.runId), status: "closed" } as any);
    const sent = s.host.sent.length;
    const a = post("/ask", { id: s.runId, pane: 1, question: "Why is the thumb there?" }).json;
    expect(a.created).toBe(true);
    expect(s.host.sessions.find((x) => x.id === a.session_id)!.input).toMatchObject({ folder_id: "f1", name: "Storyboard guide: Ch4" });
    expect(s.host.sent.slice(sent)).toEqual([{ session_id: a.session_id, text: "About pane S4-02 (index 1): Why is the thumb there?" }]);
    expect(post("/ask", { id: s.runId, pane: 1, question: "And now?" }).json).toEqual({ session_id: a.session_id, created: false });
    // Without a question about the whole chapter nothing is said for the owner.
    const n = s.host.sent.length;
    post("/ask", { id: s.runId });
    expect(s.host.sent).toHaveLength(n);
    // Silent turns are its own business.
    for (let k = 0; k < 4; k++) expect(ended(a.session_id)).toEqual({ ok: true, guide: true });
    expect(s.host.sent).toHaveLength(n);
    const guide = { sessionId: a.session_id };
    expect(ok("sbr_pane_image", { pane: 1 }, guide).label).toBe("S4-02");
    ok("sbr_room_read", { channel: "general" }, guide);
    expect(err("sbr_room_post", { channel: "general", kind: "note", text: "hi" }, guide)).toContain("takes no part");
    expect(err("sbr_resume", { run_id: s.runId }, guide)).toContain("cannot resume");
    // A chat that was deleted is replaced.
    s.dead.add(a.session_id);
    expect(post("/ask", { id: s.runId, pane: 0 }).json.created).toBe(true);
  });

  it("reports what the owner saw, on their word, with an example, for the next round", () => {
    const s = fixing();
    const { session_id } = post("/ask", { id: s.runId, pane: 3 }).json;
    const guide = { sessionId: session_id };
    const said = { pane: 3, about: "environment", severity: "MAJOR", message: "Alex is sunk into the slab.", fix: "Alex lies on top of it.", example: SET, owner_said: "she is IN the bed" };
    expect(err("sbr_owner_finding", { ...said, run_id: s.runId }, USER)).toContain("only the storyboard guide");
    expect(err("sbr_owner_finding", { ...said, owner_said: "" }, guide)).toContain("owner_said");
    const before = getReview(s.runId, run(s.runId).active_review_id!)!.roles.environment;
    const r = ok("sbr_owner_finding", said, guide);
    const e = getLedgerEntry(s.runId, r.ledger_id)!;
    expect(e).toMatchObject({ status: "open", provenance: "owner", pane: 3, note: "Reported by the owner: “she is IN the bed”", originator: { session_id: null } });
    expect(exampleOf(run(s.runId), e)).toMatchObject({ kind: "set" });
    // Nobody's review work is counted for it.
    expect(getReview(s.runId, run(s.runId).active_review_id!)!.roles.environment).toEqual(before);
    expect(get("/history", `id=${s.runId}&pane=3`).findings.map((f: any) => f.ledger_id)).toContain(r.ledger_id);
    expect(listRounds(s.runId)).toHaveLength(1);
  });
});
