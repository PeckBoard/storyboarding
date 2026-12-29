// Calls at once (docs/WRITER.md): no lost row, no id given twice, right counts,
// whatever the interleaving; a dead call's lock is taken over and its write
// finished, at every point it can die; nothing waits for ever.

import { afterEach, describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { LOCK_MS } from "../src/lock";
import { getLedger, getRun, getSessionIndex, listReviews, putRun, requireRun } from "../src/store";
import { type Told, Race, endOf, getCall, losses, nothingTold, postCall, timerCall, toolCall } from "./race";
import { ORC, USER, call, clearSweep, ok, reviewRole, reviewerSid, seedReviewing } from "./seed";
import { arb, ended, reviewAs, seedAuto } from "./autoSeed";
import { hostCalls, setHandlers } from "./fakeHost";

declare const setTimeout: (fn: (v?: unknown) => void, ms: number) => unknown;
const WORDS = "amber birch cedar delta ember fjord grove heron islet jetty knoll larch maple north onyx pearl quartz raven slate thorn umber vapor willow xenon yarrow zephyr".split(" ");
const LABELS = Array.from({ length: 24 }, (_, i) => `S4-${String(i + 1).padStart(2, "0")}`);
const ROLES = ["dialogue", "anatomy", "character"];

let race: Race | null = null;
afterEach(async () => {
  await race?.stop();
  race = null;
});

/// One reviewer: findings, two sweep answers at once for each (every other
/// first one a hit), a room note after its report-free first look.
async function reviewer(r: Race, reviewId: string, role: string, n: number, told: Told): Promise<void> {
  const sid = reviewerSid(role).sessionId;
  await r.ok("sbr_brief", { review_id: reviewId, role }, sid);
  for (let k = 0; k < n; k++) {
    const pane = (k * 5 + 2) % LABELS.length;
    const f = await r.ok("sbr_finding", { pane, severity: "MAJOR", message: `${role} ${WORDS[k]} ${WORDS[25 - k]} is wrong` }, sid);
    told.findings.push({ fid: f.finding.id, lid: f.finding.ledger_id, role, pane });
    await Promise.all(
      f.sweep.panes.slice(0, 2).map(async (p: number, i: number) => {
        const same = i === 0 && k % 2 === 0;
        const x = await r.send(toolCall("sbr_sweep", { finding_id: f.finding.id, pane: p, same }, sid));
        expect(x.error).toBeUndefined();
        told.sweeps.push({ fid: f.finding.id, pane: p });
        if (same) told.linked.push({ lid: x.linked_ledger_id, role, pane: p });
      }),
    );
  }
}

async function filing(instances: number, seed: number, noLock = false): Promise<{ lost: string[]; race: Race }> {
  const s = seedReviewing({ roles: ROLES, labels: LABELS });
  ok("sbr_env_get", { run_id: s.runId }, { sessionId: "helper" });
  const told = nothingTold();
  race = await Race.start(s.host.handlers, instances, seed, noLock);
  const r = race;
  let done = false;
  const helper = async () => {
    for (let n = 0; !done; n++) {
      const text = `note ${n} ${WORDS[n % 26]}`;
      const p = await r.ok("sbr_room_post", { channel: "general", kind: "note", text }, "helper");
      told.posts.push({ channel: "general", n: p.post, text });
      await new Promise((go) => setTimeout(go, 50));
    }
  };
  const others = async () => {
    while (!done) {
      expect((await r.send(getCall("/run", `id=${s.runId}`))).status).toBe(200);
      await r.send(timerCall);
      await r.send(endOf("s1"));
      await new Promise((go) => setTimeout(go, 100));
    }
  };
  // Without the lock anything may be refused: only the losses count then.
  const side = [helper(), others()].map((p) => (noLock ? p.catch(() => {}) : p));
  await Promise.all(ROLES.map((role) => reviewer(r, s.reviewId, role, instances > 3 ? 2 : 3, told)));
  done = true;
  await Promise.all(side);
  setHandlers(s.host.handlers);
  return { lost: losses(s.runId, s.reviewId, told, s.host.docs as any), race: r };
}

describe("calls interleaved at every host call", () => {
  it("this test does see a race: with a store that gives the lock to everybody, findings are lost", async () => {
    let lost: string[] = [];
    try {
      lost = (await filing(3, 1, true)).lost;
    } catch (e) {
      lost = [String(e)]; // a sweep of a finding already gone is refused
    }
    expect(lost.length).toBeGreaterThan(0);
  }, 60_000);

  for (const [instances, seeds] of [[2, [1, 2]], [3, [3, 4]], [8, [5]]] as const) {
    for (const seed of seeds) {
      it(`${instances} at once (order ${seed}): findings, sweeps, room posts, polls, the timer and turn ends lose nothing`, async () => {
        const { lost, race: r } = await filing(instances, seed);
        expect(lost).toEqual([]);
        expect(r.switches).toBeGreaterThan(200);
      }, 60_000);
    }
  }

  it("proposals, the originator's answers and the owner's decisions on the same entries each count once", async () => {
    const s = seedReviewing({ roles: ["dialogue"], labels: LABELS });
    const findings = Object.fromEntries([1, 6, 11, 16, 21].map((p, k) => [p, { message: `${WORDS[k]} ${WORDS[k + 9]} is wrong` }]));
    reviewRole(s.reviewId, "dialogue", { findings });
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, { sessionId: "fr" });
    const ids = Object.keys(getLedger(s.runId).entries);
    race = await Race.start(s.host.handlers, 3, 11);
    const r = race;
    const proposed = await Promise.all(ids.map((id) => r.ok("sbr_ledger_update", { ledger_id: id, status: "fixed", note: `Seen on the pane: ${id}` }, "fr")));
    const prs = proposed.map((p) => p.entry.pending_resolution.id);
    expect(new Set(prs).size).toBe(ids.length);
    const answers = await Promise.all([
      ...ids.slice(0, 3).map((id, i) => r.send(toolCall("sbr_room_post", { channel: id, kind: "agree", proposal: prs[i], text: "Yes, it is fixed." }, reviewerSid("dialogue").sessionId))),
      ...ids.slice(2).map((id) => r.send(postCall("/room/decide", { id: s.runId, ledger_id: id, status: "fixed", note: "The owner looked." }))),
      r.send(timerCall),
      r.send(getCall("/run", `id=${s.runId}`)),
    ]);
    expect(answers).toHaveLength(8);
    const after = getLedger(s.runId).entries;
    for (const id of ids) expect(after[id]).toMatchObject({ status: "fixed", pending_resolution: null });
    expect(requireRun(s.runId).open_findings).toBe(0);
    // Nothing is open, so ONE final review started, not one per call.
    expect(listReviews(requireRun(s.runId)).filter((v) => v.kind === "final")).toHaveLength(1);
  }, 60_000);

  it("the arbiter's decisions, new findings of the running review and the timer do not undo each other", async () => {
    // Shot-grammar findings: an anatomy, environment or geospatial one is
    // never called fixed on the very drawing it was found on.
    const s = seedAuto({ roles: ["shot_grammar", "character"] });
    const an = { sessionId: "an" };
    reviewAs(s.reviewId, "shot_grammar", an, { 1: [{ message: "The hatch is on the wrong wall" }], 4: [{ message: "The rail is missing" }], 6: [{ message: "The window is far too high" }] }, false);
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, { sessionId: "fr" });
    for (const id of Object.keys(getLedger(s.runId).entries)) ok("sbr_ledger_update", { ledger_id: id, status: "needs-decision", note: "It cannot be told." }, { sessionId: "fr" });
    ended(an);
    const a = arb(s);
    race = await Race.start(s.host.handlers, 3, 21);
    const r = race;
    const next = await r.ok("sbr_arbiter_next", {}, a.sessionId);
    const cases = [next.case, ...(next.same_view ?? [])];
    await Promise.all(cases.flatMap((c: any) => c.look_at).map((l: any) => r.ok("sbr_pane_image", { pane: l.pane }, a.sessionId)));
    const told = nothingTold();
    await Promise.all([
      reviewer6(r, s.reviewId, told),
      ...cases.map((c: any) => r.ok("sbr_arbiter_decide", { case_id: c.case_id, evidence: c.evidence, decision: "fixed", reason: "The pane shows it plainly, against the sheet." }, a.sessionId)),
      r.send(timerCall),
      r.send(timerCall),
    ]);
    const entries = Object.values(getLedger(s.runId).entries);
    expect(entries.filter((e) => e.role === "shot_grammar" && e.status === "fixed")).toHaveLength(cases.length);
    expect((s.host.docs as any)[`arbiter/${s.runId}`].decisions).toBe(cases.length);
    expect(losses(s.runId, s.reviewId, told, s.host.docs as any)).toEqual([]);
  }, 60_000);

  it("two resumes at once: one goes through, the other is told the run is live; its sessions hear of it once", async () => {
    const s = seedReviewing({ roles: ["dialogue"], labels: LABELS });
    ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, reviewerSid("dialogue"));
    const run = getRun(s.runId)!;
    run.status = "needs-owner";
    run.owner_reason = "a test pause";
    putRun(run);
    s.host.sent.length = 0;
    race = await Race.start(s.host.handlers, 3, 31);
    const out = await Promise.all([1, 2, 3].map(() => race!.send(postCall("/resume", { id: s.runId, note: "" }))));
    expect(out.map((o) => o.status).sort()).toEqual([200, 400, 400]);
    expect(requireRun(s.runId).resumes).toHaveLength(1);
    expect(s.host.sent.filter((m) => m.session_id === reviewerSid("dialogue").sessionId)).toHaveLength(1);
    expect(s.host.sent.filter((m) => m.session_id === "s1")).toHaveLength(1);
  }, 60_000);

  it("a call killed while others wait: they go on once its lock lapses, and nothing is lost", async () => {
    const s = seedReviewing({ roles: ROLES, labels: LABELS });
    for (const role of ROLES) ok("sbr_brief", { review_id: s.reviewId, role }, reviewerSid(role));
    race = await Race.start(s.host.handlers, 3, 41);
    const r = race;
    const told = nothingTold();
    const file = async (role: string, pane: number, killAt: number) => {
      const args = { pane, severity: "MAJOR", message: `${role} ${WORDS[pane]} ${WORDS[pane + 2]} is wrong` };
      const sid = reviewerSid(role).sessionId;
      const first = await r.send(toolCall("sbr_finding", args, sid), killAt);
      const f = first.killed ? await r.ok("sbr_finding", args, sid) : first;
      told.findings.push({ fid: f.finding.id, lid: f.finding.ledger_id, role, pane });
    };
    await Promise.all(ROLES.map((role, i) => file(role, 3 + i, [5, 9, 0][i])));
    expect(losses(s.runId, s.reviewId, told, s.host.docs as any)).toEqual([]);
  }, 60_000);
});

async function reviewer6(r: Race, reviewId: string, told: Told): Promise<void> {
  await r.ok("sbr_brief", { review_id: reviewId, role: "character" }, "ch");
  for (const pane of [0, 2, 5]) {
    const f = await r.ok("sbr_finding", { pane, severity: "MINOR", message: `The ${WORDS[pane]} ${WORDS[pane + 7]} badge is missing` }, "ch");
    told.findings.push({ fid: f.finding.id, lid: f.finding.ledger_id, role: "character", pane });
  }
}

// ── A call core kills ───────────────────────────────────────────────────────

/// Runs `fn` as a call that dies right after its n-th host call: nothing it
/// does after that reaches the store, not even giving the lock back.
/// `false` when it ended before.
function killedAfter(handlers: Record<string, any>, n: number, fn: () => void): boolean {
  let left = n;
  const dying: Record<string, any> = {};
  for (const [name, h] of Object.entries(handlers)) {
    dying[name] = (input: any) => {
      if (left <= 0) throw new Error("killed");
      left--;
      return h(input);
    };
  }
  setHandlers(dying);
  try {
    fn();
  } catch (_e) {
    // the call is dead either way
  }
  setHandlers(handlers);
  return left <= 0;
}

/// Time passes: whatever lock is held lapses.
function lapse(docs: Record<string, any>): void {
  for (const k of Object.keys(docs)) if (k.startsWith("lock/")) docs[k].at -= LOCK_MS.ttl;
}

describe("a call killed at any point", () => {
  const COPY = (x: any) => JSON.parse(JSON.stringify(x));

  /// Kill `act` after each of its host calls in turn, each time from the same
  /// store, let the lock lapse, do it again as the session is told to, and
  /// look at the result.
  function everyPoint(docs: Record<string, any>, handlers: Record<string, any>, act: () => any, look: (retried: any, n: number) => void): number {
    const start = COPY(docs);
    let n = 0;
    for (;;) {
      n++;
      const dead = killedAfter(handlers, n, act);
      if (!dead) return n;
      expect(Object.keys(docs).filter((k) => k.startsWith("lock/")).length).toBeLessThanOrEqual(1);
      lapse(docs);
      look(act(), n);
      for (const k of Object.keys(docs)) delete docs[k];
      Object.assign(docs, COPY(start));
    }
  }

  it("sbr_finding: called again, it is saved exactly once, with its sweep and every count", () => {
    const s = seedReviewing({ roles: ["dialogue"], labels: LABELS });
    const sid = reviewerSid("dialogue");
    ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, sid);
    ok("sbr_finding", { pane: 1, severity: "MAJOR", message: "The first one is wrong" }, sid);
    const docs = s.host.docs as Record<string, any>;
    const points = everyPoint(docs, s.host.handlers, () => call("sbr_finding", { pane: 9, severity: "MAJOR", message: "Quartz umber lantern hangs upside down" }, sid), (f, n) => {
      expect(f.error, `killed after host call ${n}`).toBeUndefined();
      const told = nothingTold();
      told.findings.push({ fid: f.finding.id, lid: f.finding.ledger_id, role: "dialogue", pane: 9 });
      expect(f.sweep.panes).toHaveLength(6);
      expect(losses(s.runId, s.reviewId, told, docs).filter((l) => !/^row \S+ has no entry$/.test(l)), `killed after host call ${n}`).toEqual([]);
      expect(docs[`reviews/${s.runId}:${s.reviewId}`].roles.dialogue).toMatchObject({ findings: 2, sweep_owed: 10 });
      expect(Object.keys(docs).filter((k) => k.startsWith(`findings/${s.runId}/`))).toHaveLength(2);
      expect(Object.keys(getLedger(s.runId).entries)).toHaveLength(2);
    });
    expect(points).toBeGreaterThan(30);
  }, 60_000);

  it("sbr_sweep with a hit: the answer, the linked finding and what is owed stay in step", () => {
    const s = seedReviewing({ roles: ["dialogue"], labels: LABELS });
    const sid = reviewerSid("dialogue");
    ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, sid);
    const f = ok("sbr_finding", { pane: 9, severity: "MAJOR", message: "The lantern hangs upside down" }, sid);
    const docs = s.host.docs as Record<string, any>;
    everyPoint(docs, s.host.handlers, () => call("sbr_sweep", { finding_id: f.finding.id, pane: 10, same: true }, sid), (r, n) => {
      if (r.error) expect(r.error, `killed after host call ${n}`).toMatch(/already answered/);
      expect(docs[`reviews/${s.runId}:${s.reviewId}`].roles.dialogue).toMatchObject({ findings: 2, sweep_owed: 6 });
      expect(losses(s.runId, s.reviewId, nothingTold(), docs).filter((l) => !/^row \S+ has no entry$/.test(l)), `killed after host call ${n}`).toEqual([]);
      expect(Object.keys(getLedger(s.runId).entries)).toHaveLength(2);
    });
  }, 60_000);

  it("sbr_room_post: the post and its count are there together", () => {
    const s = seedReviewing({ roles: ["dialogue"], labels: LABELS });
    ok("sbr_env_get", { run_id: s.runId }, { sessionId: "helper" });
    const docs = s.host.docs as Record<string, any>;
    everyPoint(docs, s.host.handlers, () => call("sbr_room_post", { channel: "general", kind: "note", text: "Is the lamp lit?" }, { sessionId: "helper" }), (r) => {
      expect(r.error).toBeUndefined();
      const posts = docs[`room/${s.runId}:general`].posts;
      expect(posts.map((p: any) => p.n)).toEqual(posts.map((_: any, i: number) => i + 1));
      expect(docs[`room/${s.runId}`].counts.general).toBe(posts.length);
    });
  }, 60_000);
});

// ── The lock itself ─────────────────────────────────────────────────────────

describe("the run's lock", () => {
  const seeded = () => {
    const s = seedReviewing({ roles: ["dialogue"], labels: LABELS });
    ok("sbr_brief", { review_id: s.reviewId, role: "dialogue" }, reviewerSid("dialogue"));
    return { ...s, docs: s.host.docs as Record<string, any> };
  };
  const quick = <T>(fn: () => T): T => {
    const was = { ...LOCK_MS };
    Object.assign(LOCK_MS, { call: 60, page: 60, timer: 20 });
    try {
      return fn();
    } finally {
      Object.assign(LOCK_MS, was);
    }
  };
  const FINDING = { pane: 3, severity: "MAJOR", message: "The lantern hangs upside down" };

  it("a run that stays busy: the call says so, saves nothing, and works when called again; polls still answer", () => {
    const s = seeded();
    s.docs[`lock/${s.runId}`] = { token: "someone", at: Date.now(), what: "sbr_finding" };
    const before = JSON.stringify(s.docs);
    quick(() => {
      expect(call("sbr_finding", FINDING, reviewerSid("dialogue"))).toMatchObject({ busy: true, retry: true, error: expect.stringMatching(/^Busy: .*Call it again/) });
      const page = JSON.parse(dispatch("http.request.authed", { method: "GET", path: "/api/plugin-ui/storyboarding/run", query: `id=${s.runId}` })).payload;
      expect(page.status).toBe(200);
      const decide = JSON.parse(dispatch("http.request.authed", { method: "POST", path: "/api/plugin-ui/storyboarding/cancel", query: "", body: JSON.stringify({ id: s.runId }), user: { id: "u1" } })).payload;
      expect(decide.status).toBe(503);
      expect(JSON.parse(decide.body)).toMatchObject({ busy: true, error: expect.stringMatching(/busy/) });
    });
    expect(JSON.stringify(s.docs)).toBe(before);
    delete s.docs[`lock/${s.runId}`];
    expect(call("sbr_finding", FINDING, reviewerSid("dialogue")).finding.pane).toBe(3);
    expect(Object.keys(s.docs).filter((k) => k.startsWith("lock/"))).toEqual([]);
  });

  it("a turn end whose run stays busy is kept and told by the next timer, once", () => {
    const s = seeded();
    s.docs[`lock/${s.runId}`] = { token: "someone", at: Date.now(), what: "x" };
    quick(() => expect(ended("s1")).toMatchObject({ ok: true, busy: true }));
    expect(Object.keys(s.docs).filter((k) => k.startsWith("missed_end/"))).toHaveLength(1);
    delete s.docs[`lock/${s.runId}`];
    s.host.sent.length = 0;
    // A reviewer's silent turn end is one nudge: the kept one counts once.
    s.docs[Object.keys(s.docs).find((k) => k.startsWith("missed_end/"))!].payload.session_id = reviewerSid("dialogue").sessionId;
    dispatch("timer.tick", {});
    dispatch("timer.tick", {});
    expect(Object.keys(s.docs).filter((k) => k.startsWith("missed_end/"))).toEqual([]);
    expect(s.host.sent.filter((m) => m.session_id === reviewerSid("dialogue").sessionId)).toHaveLength(1);
  });

  it("a poll and a call that only reads take no lock and write nothing", () => {
    const s = seeded();
    dispatch("http.request.authed", { method: "GET", path: "/api/plugin-ui/storyboarding/run", query: `id=${s.runId}` });
    hostCalls.length = 0;
    dispatch("http.request.authed", { method: "GET", path: "/api/plugin-ui/storyboarding/run", query: `id=${s.runId}` });
    dispatch("http.request.authed", { method: "GET", path: "/api/plugin-ui/storyboarding/state", query: "" });
    call("sbr_get", { id: s.runId }, USER);
    call("sbr_list", {}, USER);
    call("sbr_repair_check", { run_id: s.runId }, USER);
    call("sbr_audit", { run_id: s.runId, display_id: "SB-F001" }, USER);
    expect(hostCalls.filter((c) => /put|delete/.test(c.name))).toEqual([]);
  });

  it("a session of no run ends its turn without a lock or a write", () => {
    seeded();
    hostCalls.length = 0;
    expect(ended("somebody-else")).toEqual({ ok: true });
    expect(hostCalls.filter((c) => /put|delete/.test(c.name))).toEqual([]);
  });

  it("a call that works for longer than the lease keeps it; one that lost it writes nothing more", () => {
    const s = seeded();
    const real = Date.now;
    let skew = 0;
    const get = s.host.handlers.peckboard_store_get;
    // Each read of the panes takes 12 s, eight in a row: 96 s in one call.
    const slow = (step: number, thief = false) => ({
      ...s.host.handlers,
      peckboard_store_get: (i: any) => {
        if (i.collection === "panes") {
          skew += step;
          if (thief) s.docs[`lock/${s.runId}`] = { token: "thief", at: real() + skew, what: "x" };
        }
        return get(i);
      },
    });
    Date.now = () => real() + skew;
    try {
      setHandlers(slow(12_000));
      const f = call("sbr_finding", FINDING, reviewerSid("dialogue"));
      expect(f.finding.pane).toBe(3);
      expect(skew).toBeGreaterThan(0);
      setHandlers(slow(50_000, true));
      const files = () => Object.keys(s.docs).filter((k) => k.startsWith("findings/") || k.startsWith("ledger/")).length;
      const had = files();
      const cut = call("sbr_finding", { ...FINDING, pane: 7, message: "Quartz umber boots are missing" }, reviewerSid("dialogue"));
      expect(cut).toMatchObject({ busy: true, error: expect.stringMatching(/took too long/) });
      expect(files()).toBe(had);
      // It does not give away a lock that is another call's by now.
      expect(s.docs[`lock/${s.runId}`].token).toBe("thief");
    } finally {
      Date.now = real;
    }
  });

  it("every write of every flow test holds the lock: one without it is refused", () => {
    const s = seeded();
    // The guard is what the whole suite runs under (host.ts); this names it.
    expect(getSessionIndex(ORC.sessionId)?.run_id).toBe(s.runId);
    clearSweep(s.reviewId, ok("sbr_finding", FINDING, reviewerSid("dialogue")).sweep, reviewerSid("dialogue"));
    const puts = hostCalls.filter((c) => c.name === "peckboard_store_put").length;
    const locks = hostCalls.filter((c) => c.name === "peckboard_store_put_if_absent").length;
    expect(puts).toBeGreaterThan(0);
    expect(locks).toBeGreaterThan(0);
  });
});
