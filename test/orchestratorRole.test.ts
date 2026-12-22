// The orchestrator orchestrates; it does not decide (owner's rule). It has no
// say over whether a finding is valid, how serious it is, whether it is fixed
// or whether a fix is acceptable: the tools refuse it the ledger, report
// amends, fix accepts, the look timeline, a free-form redraw and judging
// notes, and the plugin routes every open entry after triage itself.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { API } from "../src/http";
import { getRound } from "../src/fixdesk";
import { ORCHESTRATOR_JUDGEMENT_TERMS, judgementIn } from "../src/sessionTools";
import { getChange, getDrawing, getLedger, getRun, listChanges, putEnv, putReview, putRun } from "../src/store";
import { emptyEnv } from "../src/types";
import { onAgentEnded } from "../src/watchdog";
import { PNG_1X1, runHost, setHandlers } from "./fakeHost";
import { seedEntry } from "./ledgerSeed";
import { commitLooks } from "./looksSeed";
import { ORC, USER, clearSweep, err, ok, reviewRole, reviewerSid, reviews, run, seedReviewing, seedRun, setPanes } from "./seed";

const FR = { sessionId: "fr-orc" };
const EB = { sessionId: "eb-orc" };
const ARTIST = { sessionId: "s2" };
const CODEX = "codex:gpt-5.5";
const TEXT = "Mara keys the airlock. ILO: Seal it. The hatch groans shut.";

/// Round 1 done in review mode with one MAJOR open on pane 2 (SB-F001).
function reviewed() {
  const seeded = seedReviewing();
  reviewRole(seeded.reviewId, "anatomy", { findings: { 2: { message: "Six fingers on the right hand" } } });
  reviewRole(seeded.reviewId, "dialogue");
  return seeded;
}

// ── Write mode, drawn, round 1 running ──────────────────────────────────────

function png(tag: string): string {
  return Buffer.concat([Buffer.from(PNG_1X1, "base64"), Buffer.from(tag)]).toString("base64");
}

function drawnWrite(ids = ["S1-01", "S1-02", "S1-03"]): { host: ReturnType<typeof runHost>; runId: string } {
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
      title: "Chapter 1",
      mode: "write",
      source: { path: "chapters/ch1.docx" },
      artist_model: CODEX,
      settings: { roles: ["dialogue", "framing"], batchWindowSec: 60, roundCap: 3, autonomous: false },
    },
    USER,
  ).run.id as string;
  const work = `.storyboards/${runId}`;
  host.texts[`${work}/manuscript.md`] = TEXT;
  ok("sbr_manuscript_set", { run_id: runId, path: `${work}/manuscript.md`, chars: TEXT.length });
  ok("sbr_shot_plan_set", {
    run_id: runId,
    panes: ids.map((id, i) => ({
      id,
      beat: `Beat of ${id}`,
      manuscript_span: { start: i * 10, end: i * 10 + 10 },
      shot: "MS",
      cast: ["mara"],
      action: `Action of ${id}`,
      prompt: `Draw ${id}`,
    })),
  });
  const r = getRun(runId)!;
  r.env_rev = 1;
  putRun(r);
  putEnv({ ...emptyEnv(runId, 1, new Date().toISOString()), committed: true });
  commitLooks(runId);
  for (const id of ids) host.files[`${work}/panes/${id}.png`] = png(id);
  ok("sbr_draw_start", { run_id: runId });
  for (const id of ids) ok("sbr_pane_drawn", { run_id: runId, pane_id: id, path: `${work}/panes/${id}.png` }, ARTIST);
  return { host, runId };
}

function post(path: string, body: any): { status: number; json: any } {
  const out = JSON.parse(
    dispatch("http.request.authed", { method: "POST", path: `${API}${path}`, query: "", body: JSON.stringify(body), user: { id: "u1" } }),
  );
  return { status: out.payload.status, json: JSON.parse(out.payload.body) };
}

// ── Refused ─────────────────────────────────────────────────────────────────

describe("the orchestrator is refused every decision", () => {
  it("cannot set a ledger status; the findings reviewer can", () => {
    const s = reviewed();
    const e = err("sbr_ledger_update", { ledger_id: "SB-F001", status: "resolved-by-evidence", note: "looks fine" });
    expect(e).toContain("the orchestrator cannot change the ledger");
    expect(e).toContain("The findings reviewer or the owner decides");
    expect(getLedger(s.runId).entries["SB-F001"].status).toBe("open");

    const r = ok("sbr_ledger_update", { run_id: s.runId, ledger_id: "SB-F001", status: "needs-decision", note: "owner call" }, FR);
    expect(r.entry.status).toBe("needs-decision");
  });

  it("cannot send or amend a role report; the findings reviewer can amend", () => {
    const s = reviewed();
    const e = err("sbr_report", { review_id: s.reviewId, role: "anatomy", data: { headline: "nothing wrong really" } });
    expect(e).toContain("the orchestrator cannot send or amend a role report");
    ok("sbr_ledger_update", { run_id: s.runId, ledger_id: "SB-F001", status: "open" }, FR);
    const amended = ok("sbr_report", { review_id: s.reviewId, role: "anatomy", data: { headline: "checked" } }, FR);
    expect(amended.next).toBe("Report amended.");
  });

  it("cannot accept a fix: sbr_fix_accept is refused, the owner's page route is not", () => {
    reviewed();
    expect(err("sbr_fix_accept", { ticket_id: "FX-anything" })).toContain("the orchestrator cannot accept a fix");
  });

  it("cannot write the look timeline; the environment builder can", () => {
    const s = seedRun();
    setPanes(s);
    const state = { from_pane: 0, clothing: "orange EVA suit" };
    expect(err("sbr_look_upsert", { run_id: s.runId, character: "mara", state })).toContain(
      "only the environment builder can (the orchestrator orchestrates, it does not decide)",
    );
    expect(err("sbr_look_commit", { run_id: s.runId })).toContain("only the environment builder can");
    ok("sbr_env_get", { run_id: s.runId }, EB);
    expect(ok("sbr_look_upsert", { run_id: s.runId, character: "mara", state }, EB).states).toBe(1);
    expect(ok("sbr_look_commit", { run_id: s.runId }, EB).rev).toBe(1);
  });

  it("cannot judge findings in an sbr_phase note while they are open", () => {
    const s = reviewed();
    const e = err("sbr_phase", { phase: "findings", note: "SB-F004 is a false positive" });
    expect(e).toContain("the orchestrator does not judge findings; the findings reviewer or the owner decides");
    for (const note of [
      "SB-F001 is not a real issue",
      "The hand is Acceptable",
      "six fingers are intentional",
      "Waived the hand",
      "ignoring SB-F001",
      "dismissed SB-F001",
      "that is justified",
      "It is by design",
    ]) {
      expect(err("sbr_phase", { phase: "findings", note })).toContain("the orchestrator does not judge findings");
    }
    expect(run(s.runId).now).not.toContain("false positive");
    // A neutral progress note is fine.
    ok("sbr_phase", { phase: "findings", note: "spawning reviewers for round 2" });
    expect(run(s.runId).now).toBe("spawning reviewers for round 2");
  });

  it("matches the judgement terms as whole words, case-insensitive", () => {
    expect(ORCHESTRATOR_JUDGEMENT_TERMS).toContain("false positive");
    expect(judgementIn("A FALSE  POSITIVE")).toBe("FALSE  POSITIVE");
    expect(judgementIn("unacceptable framing")).toBeNull();
    expect(judgementIn("signore")).toBeNull();
    expect(judgementIn("spawning reviewers for round 2")).toBeNull();
  });

  it("must cite ledger_ids when it records a fix on panes with open entries; the summary changes no status", () => {
    const s = reviewed();
    expect(err("sbr_submit_change", { summary: "Owner redrew S4-03, fixed", panes: [2] })).toContain(
      "ledger_ids is required: the panes you name have open ledger entries (SB-F001 on pane 2)",
    );
    expect(err("sbr_submit_change", { summary: "x", panes: [1], ledger_ids: ["SB-F001"] })).toContain(
      "which this change does not name in panes",
    );
    expect(err("sbr_submit_change", { summary: "x", panes: [2], ledger_ids: ["SB-F999"] })).toContain("is not in run");
    const out = ok("sbr_submit_change", { summary: "Owner redrew S4-03: SB-F001 fixed", panes: [2], ledger_ids: ["SB-F001"] });
    expect(getChange(s.runId, out.change.id)!.ledger_ids).toEqual(["SB-F001"]);
    expect(getLedger(s.runId).entries["SB-F001"].status).toBe("open");
    // A pane with nothing open needs no citation.
    ok("sbr_submit_change", { summary: "Owner moved the hatch", panes: [0] });
  });
});

// ── sbr_redraw by ledger id ─────────────────────────────────────────────────

describe("sbr_redraw takes open ledger ids, never free text", () => {
  it("refuses pane_ids, notes, an unknown id and an entry that is not open", () => {
    const { runId } = drawnWrite();
    expect(err("sbr_redraw", { run_id: runId, pane_ids: ["S1-02"], notes: "make it nicer" })).toContain(
      "pane_ids is not accepted: the orchestrator does not choose what is redrawn or why",
    );
    expect(err("sbr_redraw", { run_id: runId, notes: "make it nicer", ledger_ids: [] })).toContain("notes is not accepted");
    expect(err("sbr_redraw", { run_id: runId, ledger_ids: ["SB-F404"] })).toContain("'SB-F404' is not in run");
    const waived = seedEntry(runId, { pane: 1, message: "Hatch open", status: "resolved-by-evidence" });
    expect(err("sbr_redraw", { run_id: runId, ledger_ids: [waived] })).toContain("is resolved-by-evidence, not open");
    expect(getDrawing(runId)!.redraw).toBeNull();
  });

  it("derives the panes and gives the artist each finding's message and fix verbatim", () => {
    const { host, runId } = drawnWrite();
    const msg = "Mara's chest patch reads 'N', the style notes say 'M'.";
    const fix = "Repaint the chest patch so it reads 'M' (keep the suit orange).";
    const id = seedEntry(runId, { pane: 1, role: "character", severity: "BLOCKER", message: msg, fix });
    const out = ok("sbr_redraw", { run_id: runId, ledger_ids: [id] });
    expect(out).toMatchObject({ redraw: ["S1-02"], ledger_ids: [id] });
    expect(out.restaged).toBeUndefined();
    const doc = getDrawing(runId)!;
    expect(doc.redraw).toMatchObject({ pane_ids: ["S1-02"], ledger_ids: [id] });
    expect(doc.redraw!.notes).toBe(`${id} (character, BLOCKER, S1-02): ${msg} Fix: ${fix}`);
    const brief = host.sent[host.sent.length - 1];
    expect(brief.session_id).toBe("s2");
    expect(brief.text).toContain(`Review notes: ${id} (character, BLOCKER, S1-02): ${msg} Fix: ${fix}`);
  });
});

// ── Routing after triage ────────────────────────────────────────────────────

describe("open entries are routed by the plugin, not the orchestrator", () => {
  it("write mode: a triaged RESTAGE entry goes to the artist as a redraw with no orchestrator call", () => {
    const { host, runId } = drawnWrite();
    const round1 = reviews(runId)[0];
    const fix = "MS, camera over Ilo's left shoulder, 60° off Mara's facing";
    const id = seedEntry(runId, { pane: 1, role: "framing", message: "RESTAGE: Mara stares into the lens", fix });
    putReview({ ...getRunReview(runId, round1.id), status: "done" });
    const sentToOrc = host.sent.filter((m) => m.session_id === "s1").length;

    ok("sbr_brief", { review_id: round1.id, role: "findings_reviewer" }, FR);
    ok("sbr_ledger_update", { run_id: runId, ledger_id: id, status: "open", note: "real" }, FR);
    expect(getDrawing(runId)!.redraw).toBeNull();
    onAgentEnded({ session_id: FR.sessionId, outcome: "completed" });

    const doc = getDrawing(runId)!;
    expect(doc.redraw).toMatchObject({ pane_ids: ["S1-02"], ledger_ids: [id] });
    expect(doc.redraw!.notes).toBe(`${id} (framing, MAJOR, S1-02): RESTAGE: Mara stares into the lens Fix: ${fix}`);
    // Restaged from the reviewer's own fix.
    expect(run(runId).shot_plan_rev).toBe(2);
    const artist = host.sent.filter((m) => m.session_id === "s2").pop()!;
    expect(artist.text).toContain(`camera: ${fix}`);
    // The orchestrator is only told; it made no call.
    const told = host.sent.filter((m) => m.session_id === "s1");
    expect(told.length).toBe(sentToOrc + 1);
    expect(told[told.length - 1].text).toContain(`the plugin sent the RESTAGE entries ${id} to the artist`);
    expect(getRound(runId, round1.id)).not.toBeNull();
  });

  it("review mode: open entries stay for the owner and the fix desk", () => {
    const s = reviewed();
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, FR);
    ok("sbr_ledger_update", { run_id: s.runId, ledger_id: "SB-F001", status: "open", note: "real" }, FR);
    onAgentEnded({ session_id: FR.sessionId, outcome: "completed" });
    expect(getLedger(s.runId).entries["SB-F001"].status).toBe("open");
    expect(listChanges(run(s.runId))).toHaveLength(0);
  });
});

function getRunReview(runId: string, reviewId: string) {
  const r = reviews(runId).find((x) => x.id === reviewId);
  expect(r).toBeTruthy();
  return r!;
}

// ── The owner accepts a fix on the page ─────────────────────────────────────

/// A header-only PNG of the given size (imageSize reads the IHDR).
function sizedPng(w: number, h: number, salt: string): string {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return Buffer.concat([b, Buffer.from(salt)]).toString("base64");
}

describe("the owner's fix accept", () => {
  it("works on the page while the orchestrator's sbr_fix_accept is refused", () => {
    const labels = ["S4-01", "S4-02", "S4-03"];
    const files: Record<string, string> = { "manuscript/ch4.md": Buffer.from("MARA: Seal it.").toString("base64") };
    for (const l of labels) files[`boards/ch4/${l}.png`] = sizedPng(100, 80, l);
    const host = runHost({}, files);
    const base = host.handlers.peckboard_list_models;
    host.handlers.peckboard_list_models = () => {
      const out: any = base({});
      return { models: [...out.models, { id: "codex:gpt-5-codex", display_name: "Codex", provider: "codex", account_id: null, thinking: true, tier: 3 }] };
    };
    setHandlers(host.handlers);
    const runId = ok(
      "sbr_start",
      {
        folder_id: "f1",
        title: "Ch4",
        manuscript: "manuscript/ch4.md",
        storyboard_source: "boards/ch4",
        settings: { roles: ["anatomy"], batchWindowSec: 60, roundCap: 3, fix_model: "codex:gpt-5-codex" },
      },
      USER,
    ).run.id as string;
    ok("sbr_set_panes", { panes: labels.map((label) => ({ label, image: `boards/ch4/${label}.png` })) });
    const reviewId = ok("sbr_phase", { phase: "review" }).review.id as string;
    const sid = reviewerSid("anatomy");
    const brief = ok("sbr_brief", { review_id: reviewId, role: "anatomy" }, sid);
    for (const pane of brief.review.scope as number[]) {
      ok("sbr_pane_start", { pane }, sid);
      if (pane === 1) {
        const f = ok("sbr_finding", { pane, severity: "MAJOR", message: "Six fingers", fix: "five fingers", box: [0.1, 0.1, 0.2, 0.2] }, sid);
        if (f.sweep) clearSweep(reviewId, f.sweep, sid);
      }
      ok("sbr_pane_done", { pane, result: pane === 1 ? "finding" : "clear" }, sid);
    }
    ok("sbr_report", { data: { headline: "anatomy done" } }, sid);

    const ticket = ok("sbr_fix_desk_start", { run_id: runId }).tickets[0].id as string;
    const round = getRound(runId, reviewId)!;
    const path = `.storyboards/${runId}/fixes/${ticket}.jpg`;
    host.files[path] = sizedPng(100, 80, "fixed");
    ok("sbr_fix_proposed", { ticket_id: ticket, path }, { sessionId: round.session_id! });

    expect(err("sbr_fix_accept", { run_id: runId, ticket_id: ticket }, ORC)).toContain("the orchestrator cannot accept a fix");
    expect(run(runId).sb_rev).toBe(1);
    const accepted = post("/fix/accept", { id: runId, ticket_id: ticket });
    expect(accepted.status).toBe(200);
    expect(accepted.json.sb_rev).toBe(2);
    expect(listChanges(run(runId))).toHaveLength(1);
  });
});
