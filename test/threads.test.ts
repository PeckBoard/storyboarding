// Issue threads (src/threads.ts, docs/WRITER.md Issue Threads): sessions of a
// run debate a fix until it is decided, the findings reviewer rules a split
// thread, the owner decides what nobody else can, and the plugin applies the
// outcome with no orchestrator step.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { API } from "../src/http";
import { getThread, putThread, settleCommitted } from "../src/threads";
import { getLedger, getRun, listChanges, putEnv, putRun, putSessionIndex } from "../src/store";
import { THREAD_ROUND_CAP, emptyEnv } from "../src/types";
import { PNG_1X1, runHost, setHandlers } from "./fakeHost";
import { seedEntry } from "./ledgerSeed";
import { commitLooks } from "./looksSeed";
import { ORC, USER, err, ok, reviewerSid, run, seedReviewing } from "./seed";

const ENV = { sessionId: "env-1" };
const FR = { sessionId: "fr-1" };
const FRAMING = reviewerSid("framing");
const GEO = reviewerSid("geospatial");

function ended(sid: string): any {
  return JSON.parse(dispatch("session.agent.ended", { session_id: sid, outcome: "completed" })).payload;
}

function post(path: string, body: any): { status: number; json: any } {
  const out = JSON.parse(
    dispatch("http.request.authed", { method: "POST", path: `${API}${path}`, query: "", body: JSON.stringify(body), user: { id: "u1" } }),
  );
  return { status: out.payload.status, json: JSON.parse(out.payload.body) };
}

/// A review-mode run in round 1 with the framing and geospatial reviewers
/// briefed, a committed environment model (built by ENV), a findings reviewer
/// and one open ledger entry on pane 1.
function seed() {
  const s = seedReviewing({ roles: ["framing", "geospatial"] });
  ok("sbr_brief", { review_id: s.reviewId, role: "framing" }, FRAMING);
  ok("sbr_brief", { review_id: s.reviewId, role: "geospatial" }, GEO);
  ok(
    "sbr_env_upsert",
    {
      run_id: s.runId,
      rooms: [{ id: "R1", name: "Airlock", x: 0, y: 0, w: 6, h: 4 }],
      characters: [{ id: "mara", name: "Mara" }],
      items: [{ id: "CT-1", name: "Crate", room: "R1", x: 1, y: 1, w: 0.5, d: 0.5, h: 0.5 }],
      positions: { "1": { mara: { x: 2, y: 2, facingDeg: 0 } } },
      cameras: { "1": { x: 0.5, y: 0.5, yawDeg: 30 } },
    },
    ENV,
  );
  ok("sbr_env_commit", { run_id: s.runId }, ENV);
  putSessionIndex(FR.sessionId, { run_id: s.runId, review_id: null, role: "findings_reviewer" });
  const entry = seedEntry(s.runId, { pane: 1, role: "geospatial", message: "Crate blocks the hatch route" });
  return { ...s, entry };
}

const MOVE_CRATE = { kind: "object", item: "CT-1", x: 3, y: 2.5 };
const MOVE_MARA = { kind: "placement", pane: 1, character: "mara", x: 4, y: 1, facingDeg: 90 };

function open(s: ReturnType<typeof seed>, invite: string[], by = FRAMING): string {
  const r = ok(
    "sbr_thread_open",
    { ledger_ids: [s.entry], topic: "object", question: "Where does the crate stand in pane 1?", invite },
    by,
  );
  return r.thread_id as string;
}

function say(tid: string, sid: { sessionId: string }, stance: string, extra: Record<string, unknown>): any {
  return ok("sbr_thread_post", { thread_id: tid, stance, text: `${stance} from ${sid.sessionId}`, evidence: "pane 1 shows it", ...extra }, sid);
}

/// Debate split: framing backs P1, geospatial P2, every round, until the cap.
function splitToCap(tid: string, a: { sessionId: string }, b: { sessionId: string }): void {
  say(tid, a, "propose", { proposal: MOVE_CRATE });
  say(tid, b, "propose", { proposal: MOVE_MARA });
  for (let r = 2; r <= THREAD_ROUND_CAP; r++) {
    say(tid, a, "agree", { proposal_id: "P1" });
    say(tid, b, "object", { proposal_id: "P1" });
  }
}

function threadOf(runId: string, tid: string) {
  return getThread(runId, tid)!;
}

describe("issue threads: decided by consensus", () => {
  it("unanimous agree → decided → env builder gets the patch → its commit records ONE change citing thread and ledger ids", () => {
    const s = seed();
    const tid = open(s, ["environment_builder", "geospatial"]);
    // The invitees were woken with the brief.
    expect(s.host.sent.some((m) => m.session_id === ENV.sessionId && m.text.includes(`issue thread ${tid}`))).toBe(true);
    expect(s.host.sent.some((m) => m.session_id === GEO.sessionId && m.text.includes("sbr_thread_post"))).toBe(true);

    const p = say(tid, FRAMING, "propose", { proposal: MOVE_CRATE });
    expect(p.proposal_id).toBe("P1");
    expect(threadOf(s.runId, tid).proposals[0].lines[0]).toBe("items CT-1: x 1 → 3, y 1 → 2.5");
    say(tid, GEO, "agree", { proposal_id: "P1" });
    expect(threadOf(s.runId, tid).status).toBe("open");
    const before = listChanges(run(s.runId)).length;
    const last = say(tid, ENV, "agree", { proposal_id: "P1" });
    expect(last.status).toBe("decided");

    const apply = s.host.sent.filter((m) => m.session_id === ENV.sessionId).pop()!.text;
    expect(apply).toContain("sbr_env_upsert(");
    expect(apply).toContain('"id":"CT-1"');
    expect(apply).toContain("sbr_env_commit");
    expect(listChanges(run(s.runId)).length).toBe(before);

    ok("sbr_env_upsert", { run_id: s.runId, items: [{ id: "CT-1", x: 3, y: 2.5 }] }, ENV);
    const commit = ok("sbr_env_commit", { run_id: s.runId, summary: `issue thread ${tid}` }, ENV);
    expect(commit.threads_applied).toHaveLength(1);
    const changes = listChanges(run(s.runId));
    expect(changes.length).toBe(before + 1);
    const ch = changes[changes.length - 1];
    expect(ch.thread_id).toBe(tid);
    expect(ch.ledger_ids).toEqual([s.entry]);
    expect(ch.env_touched).toBe(true);
    expect(ch.items).toEqual(["CT-1"]);
    expect(ch.panes).toContain(1);
    expect(threadOf(s.runId, tid).status).toBe("applied");
    // A later commit records nothing more for it.
    ok("sbr_env_upsert", { run_id: s.runId, items: [{ id: "CT-1", x: 3.1 }] }, ENV);
    expect(ok("sbr_env_commit", { run_id: s.runId }, ENV).threads_applied).toBeUndefined();
  });
});

describe("issue threads: a committed decision is recognised", () => {
  it("on a host that hands documents back with sorted keys, as core does; a commit names whose it is", () => {
    const s = seed();
    const sorted = (v: any): any =>
      Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
    const read = s.host.handlers.peckboard_store_get;
    s.host.handlers.peckboard_store_get = (i: any) => sorted(read(i));
    const other = seedEntry(s.runId, { pane: 2, role: "geospatial", message: "Lens is inside the wall" });
    const camera = (pane: number, x: number) => ({ kind: "env", patch: { cameras: { [pane]: { x, y: 1.145, z: 1.2, yawDeg: 234.926, pitchDeg: -27.582, fovDeg: 23.539, aspect: 1.778 } } } });
    const decide = (ids: string[], proposal: any) => {
      const tid = ok("sbr_thread_open", { ledger_ids: ids, topic: "camera", question: "Where does the camera stand?", invite: ["geospatial"] }, FRAMING).thread_id as string;
      say(tid, FRAMING, "propose", { proposal });
      say(tid, GEO, "agree", { proposal_id: "P1" });
      expect(threadOf(s.runId, tid).status).toBe("decided");
      return tid;
    };
    const one = decide([s.entry], camera(1, 2.395));
    const two = decide([other], camera(2, 3.08));
    ok("sbr_env_upsert", { run_id: s.runId, ...camera(1, 2.395).patch }, ENV);
    const told = s.host.sent.length;
    const out = ok("sbr_env_commit", { run_id: s.runId, summary: `issue thread ${one}: pane 1 camera` }, ENV);
    expect(out.threads_applied).toEqual([{ thread_id: one, change_id: expect.any(String) }]);
    expect(threadOf(s.runId, one).status).toBe("applied");
    // The one still to be applied waits, and nobody is told it failed.
    expect(threadOf(s.runId, two)).toMatchObject({ status: "decided", apply: { note: "" } });
    expect(s.host.sent.slice(told).some((m) => m.text.includes("does not contain the decided change"))).toBe(false);
    // Its own commit without the change is still refused.
    ok("sbr_env_upsert", { run_id: s.runId, cameras: { "2": { x: 9, y: 1, yawDeg: 0 } } }, ENV);
    ok("sbr_env_commit", { run_id: s.runId, summary: `issue thread ${two}` }, ENV);
    expect(threadOf(s.runId, two)).toMatchObject({ status: "decided", apply: { change_id: null, note: expect.stringContaining("does not contain") } });

    // In an autonomous run the builder is sent on to what still waits at once,
    // and not again while it commits nothing.
    const r = getRun(s.runId)!;
    putRun({ ...r, settings: { ...r.settings, autonomous: true } });
    expect(ended(ENV.sessionId)).toMatchObject({ continued: 1 });
    expect(s.host.sent.filter((m) => m.session_id === ENV.sessionId).pop()!.text).toContain(`issue thread ${two}. Apply them`);
    ok("sbr_env_get", { run_id: s.runId }, ENV);
    expect(ended(ENV.sessionId)).toMatchObject({ progress: true });
    putRun({ ...getRun(s.runId)!, settings: { ...r.settings, autonomous: false } });
    // As 1.11.0 left them: committed, refused, waiting for good.
    const t = threadOf(s.runId, one);
    putThread({ ...t, status: "decided", apply: { ...t.apply!, change_id: null } });
    const before = listChanges(run(s.runId)).length;
    expect(settleCommitted(s.runId)).toBe(true);
    expect(threadOf(s.runId, one)).toMatchObject({ status: "applied", apply: { change_id: expect.any(String) } });
    expect(listChanges(run(s.runId)).length).toBe(before + 1);
    expect(settleCommitted(s.runId)).toBe(false);
  });
});

describe("issue threads: split, ruling and the owner", () => {
  it(`split ${THREAD_ROUND_CAP} rounds → the findings reviewer rules → applied`, () => {
    const s = seed();
    const tid = open(s, ["geospatial"]);
    splitToCap(tid, FRAMING, GEO);
    const t = threadOf(s.runId, tid);
    expect(t.status).toBe("open");
    expect(t.round).toBe(THREAD_ROUND_CAP);
    expect(t.ruling_requested?.session_id).toBe(FR.sessionId);
    expect(s.host.sent.filter((m) => m.session_id === FR.sessionId).pop()!.text).toContain("sbr_thread_rule");
    expect(err("sbr_thread_post", { thread_id: tid, stance: "agree", text: "x", evidence: "y", proposal_id: "P2" }, GEO)).toContain(
      "waits for the findings reviewer",
    );
    expect(err("sbr_thread_rule", { thread_id: tid, proposal_id: "P2", reason: "x" }, GEO)).toContain("only the findings reviewer rules");
    const r = ok("sbr_thread_rule", { thread_id: tid, proposal_id: "P2", reason: "Pane 1 shows Mara at the hatch" }, FR);
    expect(r.status).toBe("ruled");
    expect(s.host.sent.filter((m) => m.session_id === ENV.sessionId).pop()!.text).toContain('"positions":{"1":{"mara"');
    ok("sbr_env_upsert", { run_id: s.runId, positions: { "1": { mara: { x: 4, y: 1, facingDeg: 90 } } } }, ENV);
    ok("sbr_env_commit", { run_id: s.runId }, ENV);
    expect(threadOf(s.runId, tid).status).toBe("applied");
    expect(listChanges(run(s.runId)).pop()!.thread_id).toBe(tid);
  });

  it("findings reviewer is a participant + split → needs-decision → the owner's route decides", () => {
    const s = seed();
    const tid = open(s, ["findings_reviewer"]);
    splitToCap(tid, FRAMING, FR);
    const t = threadOf(s.runId, tid);
    expect(t.status).toBe("owner");
    expect(getLedger(s.runId).entries[s.entry].status).toBe("needs-decision");
    // The page shows it with the owner's decide route.
    const page = JSON.parse(JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}/run`, query: `id=${s.runId}` })).payload.body);
    expect(page.threads[0].status).toBe("owner");
    expect(post("/thread/decide", { id: s.runId, thread_id: tid, proposal_id: "P9" }).status).toBe(400);
    const d = post("/thread/decide", { id: s.runId, thread_id: tid, proposal_id: "P1" });
    expect(d.status).toBe(200);
    expect(d.json.status).toBe("decided");
    expect(threadOf(s.runId, tid).decided_by).toBe("owner");
    expect(getLedger(s.runId).entries[s.entry].status).toBe("open");
    expect(s.host.sent.filter((m) => m.session_id === ENV.sessionId).pop()!.text).toContain('"id":"CT-1"');
    expect(post("/thread/decide", { id: s.runId, thread_id: tid, proposal_id: "P1" }).status).toBe(400);
  });

  it("a ruling of null goes to the owner; the owner may decide no change", () => {
    const s = seed();
    const tid = open(s, ["geospatial"]);
    splitToCap(tid, FRAMING, GEO);
    ok("sbr_thread_rule", { thread_id: tid, proposal_id: null, reason: "The manuscript does not say" }, FR);
    expect(threadOf(s.runId, tid).status).toBe("owner");
    expect(getLedger(s.runId).entries[s.entry].status).toBe("needs-decision");
    const d = post("/thread/decide", { id: s.runId, thread_id: tid, proposal_id: "none" });
    expect(d.json.status).toBe("closed");
  });
});

describe("issue threads: who may do what", () => {
  it("refuses the orchestrator's open, post and rule, but lets it read", () => {
    const s = seed();
    expect(err("sbr_thread_open", { ledger_ids: [s.entry], topic: "object", question: "q", invite: ["geospatial"] }, ORC)).toContain(
      "orchestrates, it does not decide",
    );
    const tid = open(s, ["geospatial"]);
    expect(err("sbr_thread_post", { thread_id: tid, stance: "propose", text: "t", evidence: "e", proposal: MOVE_CRATE }, ORC)).toContain(
      "orchestrator cannot",
    );
    expect(err("sbr_thread_rule", { thread_id: tid, proposal_id: null, reason: "r" }, ORC)).toContain("orchestrator cannot");
    expect(ok("sbr_thread_get", { thread_id: tid }, ORC).thread.id).toBe(tid);
    expect(err("sbr_thread_open", { ledger_ids: [s.entry], topic: "object", question: "q", invite: ["orchestrator"] }, FRAMING)).toContain(
      "cannot be invited",
    );
  });

  it("refuses a non-participant's post, an absent role, a thread with nothing linked", () => {
    const s = seed();
    const tid = open(s, ["geospatial"]);
    expect(err("sbr_thread_post", { thread_id: tid, stance: "propose", text: "t", evidence: "e", proposal: MOVE_CRATE }, ENV)).toContain(
      "not a participant",
    );
    expect(err("sbr_thread_open", { ledger_ids: [s.entry], topic: "art", question: "q", invite: ["artist"] }, FRAMING)).toContain(
      "is not a role present",
    );
    expect(err("sbr_thread_open", { topic: "object", question: "q", invite: ["geospatial"] }, FRAMING)).toContain("at least one ledger_id or a pane");
  });

  it("refuses a proposal with an unknown env id, and a look proposal without a cite", () => {
    const s = seed();
    const tid = open(s, ["geospatial"]);
    expect(
      err("sbr_thread_post", { thread_id: tid, stance: "propose", text: "t", evidence: "e", proposal: { kind: "env", patch: { items: [{ id: "NOPE", x: 1 }] } } }, FRAMING),
    ).toContain("'NOPE' is not in the environment model");
    expect(
      err("sbr_thread_post", { thread_id: tid, stance: "propose", text: "t", evidence: "e", proposal: { kind: "placement", pane: 1, character: "ilo", x: 1 } }, FRAMING),
    ).toContain("'ilo', which is not in the environment model");
    expect(
      err(
        "sbr_thread_post",
        { thread_id: tid, stance: "propose", text: "t", evidence: "e", proposal: { kind: "look", character: "mara", state: { from_pane: 1, clothing: "torn sleeve" } } },
        FRAMING,
      ),
    ).toContain("cite is required");
    // With the cite it is accepted.
    const ok1 = say(tid, FRAMING, "propose", {
      proposal: { kind: "look", character: "mara", state: { from_pane: 1, clothing: "torn sleeve", cite: "chars 10-20: 'she tears it'" } },
    });
    expect(ok1.proposal_id).toBe("P1");
    expect(err("sbr_thread_post", { thread_id: tid, stance: "agree", text: "t", evidence: "e", proposal_id: "P7" }, GEO)).toContain("'P7' is not a proposal");
  });
});

describe("issue threads: silent participants", () => {
  it("a silent participant is nudged once, then dropped from the vote; the rest decide", () => {
    const s = seed();
    const tid = open(s, ["geospatial", "environment_builder"]);
    say(tid, FRAMING, "propose", { proposal: MOVE_CRATE });
    say(tid, ENV, "agree", { proposal_id: "P1" });
    expect(threadOf(s.runId, tid).status).toBe("open");
    ended(GEO.sessionId);
    // (The reviewer's own watchdog nudge about its review may follow it.)
    expect(s.host.sent.some((m) => m.session_id === GEO.sessionId && m.text.includes("still needs your post"))).toBe(true);
    expect(threadOf(s.runId, tid).participants.find((p) => p.role === "geospatial")!.active).toBe(true);
    ended(GEO.sessionId);
    const t = threadOf(s.runId, tid);
    expect(t.participants.find((p) => p.role === "geospatial")!.active).toBe(false);
    expect(t.notes.join(" ")).toMatch(/Geospatial · 2D dropped from the vote/);
    expect(t.status).toBe("decided");
  });

  it("a single remaining participant → the findings reviewer rules", () => {
    const s = seed();
    const tid = open(s, ["geospatial"]);
    say(tid, FRAMING, "propose", { proposal: MOVE_CRATE });
    ended(GEO.sessionId);
    ended(GEO.sessionId);
    const t = threadOf(s.runId, tid);
    expect(t.ruling_requested?.why).toContain("fewer than two active participants");
    ok("sbr_thread_rule", { thread_id: tid, proposal_id: "P1", reason: "Pane 1 shows the crate by the hatch" }, FR);
    expect(threadOf(s.runId, tid).status).toBe("ruled");
  });
});

// ── Write mode: an art thread redraws with the decided text ─────────────────

const CODEX = "codex:gpt-5.5";
const ARTIST = { sessionId: "s2" };

function writeSeed() {
  const host = runHost({}, {}, {});
  const models = (host.handlers.peckboard_list_models as any)().models;
  host.handlers.peckboard_list_models = () => ({
    models: [...models, { id: CODEX, display_name: "GPT-5.5", provider: "codex", account_id: null, thinking: true, tier: 4 }],
  });
  setHandlers(host.handlers);
  const runId = ok(
    "sbr_start",
    {
      folder_id: "f1",
      title: "Ch1",
      mode: "write",
      source: { path: "chapters/ch1.docx" },
      artist_model: CODEX,
      settings: { roles: ["dialogue", "anatomy"], batchWindowSec: 60, roundCap: 3, autonomous: false },
    },
    USER,
  ).run.id as string;
  const work = `.storyboards/${runId}`;
  const text = "Mara keys the airlock. ILO: Seal it.";
  host.texts[`${work}/manuscript.md`] = text;
  ok("sbr_manuscript_set", { run_id: runId, path: `${work}/manuscript.md`, chars: text.length });
  const ids = ["S1-01", "S1-02"];
  ok("sbr_shot_plan_set", {
    run_id: runId,
    panes: ids.map((id, i) => ({
      id,
      beat: `Beat ${id}`,
      manuscript_span: { start: i * 10, end: i * 10 + 10 },
      shot: "MS",
      cast: ["mara"],
      dialogue: [],
      action: `Action ${id}`,
      prompt: `Draw ${id}`,
    })),
  });
  const r = getRun(runId)!;
  r.env_rev = 1;
  putRun(r);
  putEnv({ ...emptyEnv(runId, 1, new Date().toISOString()), committed: true, characters: [{ id: "mara", name: "Mara", heightM: 1.7, colour: "" }] });
  commitLooks(runId);
  const png = (tag: string) => Buffer.concat([Buffer.from(PNG_1X1, "base64"), Buffer.from(tag)]).toString("base64");
  for (const id of ids) host.files[`${work}/panes/${id}.png`] = png(id);
  ok("sbr_draw_start", { run_id: runId });
  for (const id of ids) ok("sbr_pane_drawn", { run_id: runId, pane_id: id, path: `${work}/panes/${id}.png` }, ARTIST);
  const reviewId = run(runId).active_review_id!;
  return { host, runId, work, reviewId, png };
}

describe("issue threads: art in write mode", () => {
  it("a decided art thread redraws with the decided text verbatim and records the change citing the thread", () => {
    const s = writeSeed();
    const ANAT = reviewerSid("anatomy");
    const DIAL = reviewerSid("dialogue");
    ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, ANAT);
    ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, DIAL);
    const entry = seedEntry(s.runId, { pane: 0, role: "anatomy", message: "Left glove has six fingers", fix: "five fingers" });
    const tid = ok("sbr_thread_open", { ledger_ids: [entry], topic: "art", question: "Which hand pose fixes the glove?", invite: ["dialogue"] }, ANAT)
      .thread_id as string;
    const decided = "Draw Mara's left glove with five fingers, palm out, thumb towards the hatch";
    say(tid, ANAT, "propose", { proposal: { kind: "art", ledger_ids: [entry], text: decided } });
    expect(say(tid, DIAL, "agree", { proposal_id: "P1" }).status).toBe("decided");
    const brief = s.host.sent.filter((m) => m.session_id === ARTIST.sessionId).pop()!.text;
    expect(brief).toContain(`Decided in issue thread ${tid}: ${decided}`);
    s.host.files[`${s.work}/panes/S1-01.jpg`] = s.png("S1-01 redrawn");
    ok("sbr_pane_drawn", { run_id: s.runId, pane_id: "S1-01", path: `${s.work}/panes/S1-01.jpg` }, ARTIST);
    const ch = listChanges(run(s.runId)).pop()!;
    expect(ch.thread_id).toBe(tid);
    expect(ch.ledger_ids).toEqual([entry]);
    expect(ch.summary).toContain(decided.slice(0, 40));
    expect(threadOf(s.runId, tid).status).toBe("applied");
  });
});

describe("issue threads: looks and prompts", () => {
  it("a decided look thread goes to the environment builder; its look commit records the change", () => {
    const s = seed();
    const tid = open(s, ["environment_builder"]);
    const state = { from_pane: 1, clothing: "torn sleeve", cite: "chars 10-20: 'she tears it'" };
    say(tid, FRAMING, "propose", { proposal: { kind: "look", character: "mara", state } });
    expect(say(tid, ENV, "agree", { proposal_id: "P1" }).status).toBe("decided");
    expect(s.host.sent.filter((m) => m.session_id === ENV.sessionId).pop()!.text).toContain("sbr_look_upsert(");
    ok("sbr_look_upsert", { run_id: s.runId, character: "mara", state }, ENV);
    const c = ok("sbr_look_commit", { run_id: s.runId }, ENV);
    expect(c.threads_applied[0].thread_id).toBe(tid);
    const ch = listChanges(run(s.runId)).pop()!;
    expect(ch.thread_id).toBe(tid);
    expect(ch.env_touched).toBe(false);
    expect(threadOf(s.runId, tid).status).toBe("applied");
  });

  it("reviewer and findings reviewer briefs explain threads; the orchestrator only reads them", () => {
    const s = seed();
    const brief = ok("sbr_brief", { review_id: s.reviewId, role: "framing" }, FRAMING);
    const text = JSON.stringify(brief);
    expect(text).toContain("sbr_thread_open");
    expect(text).toContain(`after ${THREAD_ROUND_CAP} rounds`);
    const orc = s.host.sessions[0].input.system_prompt as string;
    expect(orc).toContain("You may READ them; you never");
  });
});
