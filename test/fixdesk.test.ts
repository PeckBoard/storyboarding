import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
// The fix desk (src/fixdesk.ts, docs/WRITER.md Fix Desk): open findings with
// a box become one ticket per pane, the desk proposes composited fixes, the
// owner accepts (new storyboard revision + one change) or rejects them.

import { describe, expect, it } from "vitest";
import { dispatch } from "../src/lib";
import { API } from "../src/http";
import { buildTickets, changedOutside, showsPatch, ticketBrief, compositeCommands, getRound, insideRects, paddedRect } from "../src/fixdesk";
import { getActivity, getChange, getLedger, getPanes, getReview, listChanges } from "../src/store";
import { onAgentEnded } from "../src/watchdog";
import { runHost, setHandlers } from "./fakeHost";
import { ORC, USER, clearSweep, err, ok, reviewerSid, run, reviews } from "./seed";

const LABELS = ["S4-01", "S4-02", "S4-03", "S4-04", "S4-05", "S4-06", "S4-07"];

/// A header-only PNG of the given size (imageSize reads the IHDR), salted so
/// every pane hashes differently.
function png(w: number, h: number, salt: string): string {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return Buffer.concat([b, Buffer.from(salt)]).toString("base64");
}

function seed(opts: { write?: false; fixModel?: string | null; fixSeverities?: string[] } = {}) {
  const files: Record<string, string> = { "manuscript/ch4.md": Buffer.from("MARA: Seal it.").toString("base64") };
  for (const l of LABELS) files[`boards/ch4/${l}.png`] = png(100, 80, l);
  const host = runHost({}, files);
  const base = host.handlers.peckboard_list_models;
  host.handlers.peckboard_list_models = () => {
    const out: any = base({});
    return { models: [...out.models, { id: "codex:gpt-5-codex", display_name: "Codex", provider: "codex", account_id: null, thinking: true, tier: 3 }] };
  };
  setHandlers(host.handlers);
  const settings: any = { roles: ["anatomy", "character"], batchWindowSec: 60, roundCap: 3, autonomous: false };
  if (opts.fixModel !== null) settings.fix_model = opts.fixModel ?? "codex:gpt-5-codex";
  if (opts.fixSeverities) settings.fix_severities = opts.fixSeverities;
  const started = ok(
    "sbr_start",
    { folder_id: "f1", title: "Ch4", manuscript: "manuscript/ch4.md", storyboard_source: "boards/ch4", settings },
    USER,
  );
  const runId = started.run.id as string;
  ok("sbr_set_panes", { panes: LABELS.map((label) => ({ label, image: `boards/ch4/${label}.png` })) });
  const reviewId = ok("sbr_phase", { phase: "review" }).review.id as string;
  return { host, runId, reviewId };
}

type F = { severity: string; message: string; box?: number[]; fix?: string };

/// A reviewer files `findings` (pane → list), clears its sweeps and reports.
function reviewWith(reviewId: string, role: string, findings: Record<number, F[]>): void {
  const sid = reviewerSid(role);
  const brief = ok("sbr_brief", { review_id: reviewId, role }, sid);
  for (const pane of brief.review.scope as number[]) {
    ok("sbr_pane_start", { pane }, sid);
    for (const f of findings[pane] ?? []) {
      const r = ok("sbr_finding", { pane, fix: "fix it", ...f }, sid);
      if (r.sweep) clearSweep(reviewId, r.sweep, sid);
    }
    ok("sbr_pane_done", { pane, result: findings[pane]?.length ? "finding" : "clear" }, sid);
  }
  ok("sbr_report", { data: { headline: `${role} done` } }, sid);
}

/// Round 1 with: two reviewers on pane 4, a MINOR-only pane 1, a RESTAGE on
/// pane 6 and a box-less MAJOR on pane 0.
function standardReview(s: ReturnType<typeof seed>): void {
  reviewWith(s.reviewId, "anatomy", {
    0: [{ severity: "MAJOR", message: "Hip joint bends backwards" }],
    4: [{ severity: "MAJOR", message: "Left glove has six fingers", box: [0.1, 0.1, 0.2, 0.2], fix: "five fingers" }],
    6: [{ severity: "MAJOR", message: "RESTAGE: frontal close-up again", box: [0.2, 0.2, 0.5, 0.5] }],
  });
  // The seal line is the character's: a test excuses it, and an anatomy
  // finding is never excused.
  reviewWith(s.reviewId, "character", {
    1: [{ severity: "MINOR", message: "Seal line faint", box: [0.6, 0.6, 0.2, 0.2] }],
    4: [{ severity: "BLOCKER", message: "Chest patch reads N, not M", box: [0.5, 0.5, 0.2, 0.2], fix: "patch reads M" }],
  });
}

function deskSid(s: ReturnType<typeof seed>): { sessionId: string } {
  const round = getRound(s.runId, s.reviewId)!;
  return { sessionId: round.session_id! };
}

function post(path: string, body: any): { status: number; json: any } {
  const out = JSON.parse(
    dispatch("http.request.authed", { method: "POST", path: `${API}${path}`, query: "", body: JSON.stringify(body), user: { id: "u1" } }),
  );
  return { status: out.payload.status, json: JSON.parse(out.payload.body) };
}

function propose(s: ReturnType<typeof seed>, ticket: string, b64: string): any {
  const path = `.storyboards/${s.runId}/fixes/${ticket}.jpg`;
  s.host.files[path] = b64;
  return ok("sbr_fix_proposed", { ticket_id: ticket, path }, deskSid(s));
}

describe("tickets", () => {
  it("groups by pane, merges both reviewers on pane 4, keeps MINOR, leaves out RESTAGE and box-less", () => {
    const s = seed();
    standardReview(s);
    const out = ok("sbr_fix_desk_start", { run_id: s.runId });
    expect(out.status).toBe("working");
    expect(out.tickets.map((t: any) => t.pane)).toEqual([1, 4]);
    const four = out.tickets.find((t: any) => t.pane === 4);
    expect(four.asks).toHaveLength(2);
    expect(out.notes.join(" ")).toMatch(/RESTAGE/);
    expect(out.notes.join(" ")).toMatch(/no box/);
    const round = getRound(s.runId, s.reviewId)!;
    const t4 = round.tickets.find((t) => t.pane === 4)!;
    expect(t4.asks.map((a) => a.role).sort()).toEqual(["anatomy", "character"]);
    expect(t4.rects[0]).toEqual([6, 4, 34, 28]);
    // The desk session runs on fix_model and is briefed on the first ticket.
    const created = s.host.sessions[s.host.sessions.length - 1];
    expect(created.input.model).toBe("codex:gpt-5-codex");
    const brief = s.host.sent.filter((m) => m.session_id === created.id).pop()!.text;
    expect(brief).toMatch(/Fix ticket .* pane 1 \(S4-02\)/);
    expect(brief).toMatch(/magick boards\/ch4\/S4-02\.png/);
    // The desk can look at the pane.
    expect(ok("sbr_pane_image", { pane: 1 }, deskSid(s)).width).toBe(100);
    // A second start is refused.
    expect(err("sbr_fix_desk_start", { run_id: s.runId })).toMatch(/already has a fix desk round/);
  });

  it("write mode: a pane being redrawn for RESTAGE gets no area-fix ticket; review mode keeps it", () => {
    const s = seed();
    reviewWith(s.reviewId, "anatomy", {
      4: [{ severity: "MAJOR", message: "Left glove has six fingers", box: [0.1, 0.1, 0.2, 0.2] }],
      6: [{ severity: "MAJOR", message: "RESTAGE: frontal close-up again", box: [0.2, 0.2, 0.5, 0.5] }],
    });
    reviewWith(s.reviewId, "character", {
      6: [{ severity: "MAJOR", message: "Chest patch blank", box: [0.5, 0.5, 0.2, 0.2] }],
    });
    const review = getReview(s.runId, s.reviewId)!;
    const r = run(s.runId);
    // Review mode: no automatic redraw, so pane 6's area finding keeps its ticket.
    expect(buildTickets(r, review).tickets.map((t) => t.pane)).toEqual([4, 6]);
    // Write mode: pane 6 is redrawn whole, so its area fix waits for the redraw.
    const write = buildTickets({ ...r, mode: "write" } as any, review);
    expect(write.tickets.map((t) => t.pane)).toEqual([4]);
    expect(write.notes.join(" ")).toMatch(/being redrawn for RESTAGE.*S4-07/);
  });

  it("fix_severities [blocker, major] skips a MINOR-only pane", () => {
    const s = seed({ fixSeverities: ["blocker", "major"] });
    expect(run(s.runId).settings.fix_severities).toEqual(["BLOCKER", "MAJOR"]);
    standardReview(s);
    const out = ok("sbr_fix_desk_start", {});
    expect(out.tickets.map((t: any) => t.pane)).toEqual([4]);
    expect(out.notes.join(" ")).toMatch(/fix_severities/);
  });

  it("refuses a bad fix_severities and a non-image fix_model", () => {
    const host = runHost({}, {});
    setHandlers(host.handlers);
    const base = { folder_id: "f1", title: "x", manuscript: "m.md", storyboard_source: "b" };
    expect(err("sbr_start", { ...base, settings: { fix_severities: ["huge"] } }, USER)).toMatch(/fix_severities\[0\]/);
    expect(err("sbr_start", { ...base, settings: { fix_model: "claude:claude-opus-5" } }, USER)).toMatch(/settings.fix_model/);
  });

  it("review mode without fix_model is skipped with an activity note", () => {
    const s = seed({ fixModel: null });
    standardReview(s);
    const out = ok("sbr_fix_desk_start", {});
    expect(out.status).toBe("skipped");
    expect(getActivity(s.runId).some((l) => /Fix desk skipped/.test(l.text))).toBe(true);
  });

  it("waits for the findings reviewer to set every open entry, then paints only the ones still open", () => {
    const s = seed();
    standardReview(s);
    const fr = { sessionId: "fr-1" };
    const brief = ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, fr);
    const entries = brief.ledger as { ledger_id: string; pane: number; role: string }[];
    expect(entries).toHaveLength(5);
    // One entry set, a turn with progress ends: the desk does NOT start yet.
    const [first, ...rest] = entries;
    ok("sbr_ledger_update", { ledger_id: first.ledger_id, status: "open", note: "real" }, fr);
    onAgentEnded({ session_id: "fr-1", outcome: "completed" });
    expect(getRound(s.runId, s.reviewId)).toBe(null);
    expect(getActivity(s.runId).some((l) => /Fix desk waits for triage/.test(l.text))).toBe(true);
    // The rest set: pane 1 proved wrong, the character's pane-4 ask needs the owner.
    for (const e of rest) {
      const status =
        e.pane === 1 ? "resolved-by-evidence" : e.pane === 4 && e.role === "character" ? "needs-decision" : "open";
      ok("sbr_ledger_update", { ledger_id: e.ledger_id, status, note: "triaged" }, fr);
    }
    onAgentEnded({ session_id: "fr-1", outcome: "completed" });
    const round = getRound(s.runId, s.reviewId)!;
    expect(round.status).toBe("working");
    // Only still-open entries become tickets: no pane 1, and pane 4 has the anatomy ask only.
    expect(round.tickets.map((t) => t.pane)).toEqual([4]);
    expect(round.tickets[0].asks.map((a) => a.role)).toEqual(["anatomy"]);
  });

  it("does not start by itself while triage is unfinished, but sbr_fix_desk_start does", () => {
    const s = seed();
    standardReview(s);
    const fr = { sessionId: "fr-2" };
    ok("sbr_brief", { review_id: s.reviewId, role: "findings_reviewer" }, fr);
    onAgentEnded({ session_id: "fr-2", outcome: "completed" });
    expect(getRound(s.runId, s.reviewId)).toBe(null);
    expect(ok("sbr_fix_desk_start", { run_id: s.runId }).status).toBe("working");
  });
});

describe("proposals", () => {
  it("refuses wrong dimensions, the unchanged original and paths outside fixes/", () => {
    const s = seed();
    standardReview(s);
    const t = ok("sbr_fix_desk_start", {}).tickets[0].id;
    const sid = deskSid(s);
    const path = `.storyboards/${s.runId}/fixes/${t}.jpg`;
    s.host.files[path] = png(50, 50, "x");
    expect(err("sbr_fix_proposed", { ticket_id: t, path }, sid)).toMatch(/50×50 px but pane S4-02 is 100×80/);
    s.host.files[path] = s.host.files["boards/ch4/S4-02.png"];
    expect(err("sbr_fix_proposed", { ticket_id: t, path }, sid)).toMatch(/original pane, unchanged/);
    expect(err("sbr_fix_proposed", { ticket_id: t, path: "boards/x.jpg" }, sid)).toMatch(/must be under/);
    // Only the fix desk may propose.
    expect(err("sbr_fix_proposed", { ticket_id: t, path }, ORC)).toMatch(/cannot propose a fix/);
    const okd = propose(s, t, png(100, 80, "fixed"));
    expect(okd.status).toBe("proposed");
    expect(okd.verified_outside).toBe(false);
  });

  it("a conflict sets needs-decision and drops the ask from the ticket", () => {
    const s = seed();
    standardReview(s);
    const tickets = ok("sbr_fix_desk_start", {}).tickets;
    const t4 = tickets.find((t: any) => t.pane === 4);
    const sid = deskSid(s);
    const lid = t4.asks[1];
    expect(err("sbr_fix_conflict", { ticket_id: t4.id, ledger_ids: ["SB-F999"], note: "x" }, sid)).toMatch(/not an ask/);
    const out = ok("sbr_fix_conflict", { ticket_id: t4.id, ledger_ids: [lid], note: "patch letter disputed" }, sid);
    expect(out.needs_decision).toEqual([lid]);
    expect(out.asks_left).toEqual([t4.asks[0]]);
    expect(getLedger(s.runId).entries[lid].status).toBe("needs-decision");
  });

  it("the turn end briefs the next ticket after a proposal, and nudges a silent turn", () => {
    const s = seed();
    standardReview(s);
    const [t1, t2] = ok("sbr_fix_desk_start", {}).tickets.map((t: any) => t.id);
    const sid = deskSid(s);
    onAgentEnded({ session_id: sid.sessionId, outcome: "completed" });
    expect(s.host.sent[s.host.sent.length - 1].text).toMatch(new RegExp(`ticket ${t1} .*still owed`));
    propose(s, t1, png(100, 80, "f1"));
    onAgentEnded({ session_id: sid.sessionId, outcome: "completed" });
    expect(s.host.sent[s.host.sent.length - 1].text).toMatch(new RegExp(`Fix ticket ${t2}`));
  });
});

describe("accept and reject", () => {
  it("accept → new storyboard revision and ONE change for every accept in the batch window, scope ± 1", () => {
    const s = seed();
    standardReview(s);
    const tickets = ok("sbr_fix_desk_start", {}).tickets;
    const t1 = tickets.find((t: any) => t.pane === 1).id;
    const t4 = tickets.find((t: any) => t.pane === 4).id;
    propose(s, t1, png(100, 80, "fix1"));
    propose(s, t4, png(100, 80, "fix4"));
    expect(run(s.runId).sb_rev).toBe(1);

    const a = post("/fix/accept", { id: s.runId, ticket_id: t4 });
    expect(a.status).toBe(200);
    expect(a.json.sb_rev).toBe(2);
    expect(run(s.runId).sb_rev).toBe(2);
    const panes = getPanes(s.runId, 2);
    expect(panes[4].image).toBe(getRound(s.runId, s.reviewId)!.tickets.find((t) => t.id === t4)!.proposal!.sha);
    expect(panes[3].image).toBe(getPanes(s.runId, 1)[3].image);
    let changes = listChanges(run(s.runId));
    expect(changes).toHaveLength(1);
    const batch = reviews(s.runId).find((r) => r.status === "batching")!;
    expect(batch.scope).toEqual([3, 4, 5]);

    // The owner accepts on the page; the orchestrator's sbr_fix_accept is refused.
    expect(err("sbr_fix_accept", { ticket_id: t1 })).toMatch(/the orchestrator cannot accept a fix/);
    const b = post("/fix/accept", { id: s.runId, ticket_id: t1 }).json;
    expect(b.joined).toBe(true);
    expect(run(s.runId).sb_rev).toBe(3);
    changes = listChanges(run(s.runId));
    expect(changes).toHaveLength(1);
    expect(getChange(s.runId, changes[0].id)!.panes).toEqual([1, 4]);
    expect(reviews(s.runId).find((r) => r.status === "batching")!.scope).toEqual([0, 1, 2, 3, 4, 5]);
    // Not twice.
    expect(post("/fix/accept", { id: s.runId, ticket_id: t4 }).json.error).toMatch(/is accepted/);
  });

  it("reject closes the ticket and leaves its findings open", () => {
    const s = seed();
    standardReview(s);
    const t4 = ok("sbr_fix_desk_start", {}).tickets.find((t: any) => t.pane === 4);
    expect(post("/fix/reject", { id: s.runId, ticket_id: t4.id }).json.error).toMatch(/only a proposed fix/);
    propose(s, t4.id, png(100, 80, "fix4"));
    const r = post("/fix/reject", { id: s.runId, ticket_id: t4.id, note: "wrong hand" });
    expect(r.json.status).toBe("rejected");
    for (const lid of t4.asks) expect(getLedger(s.runId).entries[lid].status).toBe("open");
    expect(run(s.runId).sb_rev).toBe(1);
    expect(listChanges(run(s.runId))).toHaveLength(0);
  });

  it("GET run carries the fix desk rounds", () => {
    const s = seed();
    standardReview(s);
    ok("sbr_fix_desk_start", {});
    const out = JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}/run`, query: `id=${s.runId}` }));
    const j = JSON.parse(out.payload.body);
    expect(j.fix_desk.rounds[0].tickets).toHaveLength(2);
    expect(j.fix_desk.model).toBe("codex:gpt-5-codex");
  });
});

describe("pixels and commands (pure)", () => {
  it("pads a box by 4% and clips it to the pane", () => {
    expect(paddedRect([0, 0, 0.5, 0.5], 100, 100)).toEqual([0, 0, 54, 54]);
    // Where a rect ends at the edge of the image, so does the mask.
    const mask = (rects: any, converter: string) => compositeCommands({ converter } as any, { width: 1600, height: 900, rects, orig_path: "o.jpg" } as any, "e.png", "out.jpg")[0];
    expect(mask([[80, 0, 1056, 748]], "ffmpeg")).toContain("drawbox=x=98:y=0:w=940:h=730:");
    expect(mask([[80, 0, 1600, 900]], "convert")).toContain("rectangle 98,0 1599,899");
    expect(mask([[80, 40, 1056, 748]], "convert")).toContain("rectangle 98,58 1037,729");
    expect(paddedRect([0.9, 0.9, 0.1, 0.1], 100, 100)).toEqual([86, 86, 100, 100]);
    expect(insideRects([[0, 0, 10, 10]], 9, 9)).toBe(true);
    expect(insideRects([[0, 0, 10, 10]], 10, 9)).toBe(false);
  });

  it("detects a pixel change outside the padded boxes, and ignores one inside", () => {
    const w = 10;
    const h = 10;
    const before = new Array(w * h).fill(0);
    const inside = [...before];
    inside[2 * w + 2] = 255;
    expect(changedOutside(before, inside, w, h, 1, [[0, 0, 5, 5]])).toBe(null);
    const outside = [...inside];
    outside[8 * w + 8] = 3;
    expect(changedOutside(before, outside, w, h, 1, [[0, 0, 5, 5]])).toEqual([8, 8]);
    expect(changedOutside(before, outside, w, h, 1, [[0, 0, 5, 5]], 5)).toBe(null);
  });

  it.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)("ffmpeg puts a patch in with a soft edge, and leaves the rest of the pane alone", () => {
    const dir = mkdtempSync(join(process.cwd(), "tmp-ffmpeg-"));
    const sh = (c: string) => execFileSync("sh", ["-c", c], { cwd: dir, stdio: "pipe" });
    try {
      sh("ffmpeg -loglevel error -f lavfi -i color=c=0x606060:s=800x450 -frames:v 1 a.png");
      sh("ffmpeg -loglevel error -f lavfi -i color=c=0xa0a0a0:s=1600x900 -frames:v 1 g.png");
      const t = { orig_path: "a.png", width: 800, height: 450, rects: [[200, 100, 500, 300], [600, 50, 700, 150]] } as any;
      sh(compositeCommands({ converter: "ffmpeg" } as any, t, "g.png", "o.png")[0]);
      const px = execFileSync("ffmpeg", ["-loglevel", "error", "-i", "o.png", "-vf", "format=rgb24", "-f", "rawvideo", "-"], { cwd: dir, maxBuffer: 1e8 });
      const at = (x: number, y: number) => px[(y * 800 + x) * 3];
      expect([at(100, 200), at(350, 200), at(650, 100)].map((v, i) => Math.abs(v - [0x60, 0xa0, 0xa0][i]) < 6)).toEqual([true, true, true]);
      // Along the edge the tone climbs in small steps: no line to see.
      const steps = Array.from({ length: 40 }, (_, k) => at(191 + k, 200) - at(190 + k, 200));
      expect(Math.max(...steps)).toBeLessThan(16);
      expect(steps.reduce((a, b) => a + b, 0)).toBeGreaterThan(50);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes the next image whole when the last one showed that it was patched in", () => {
    const t = { id: "FX-1-1", pane: 1, label: "S1-02", width: 1600, height: 900, orig_path: "a.jpg", asks: [{ ledger_id: "SB-F1", role: "character", severity: "MAJOR", message: "No blanket", fix: "Show it", box: [0, 0.3, 0.4, 0.2] }], rects: [[0, 200, 700, 520]], status: "queued" } as any;
    const seam = { ...t, again: "Slate folds now separate clearly from blue hair. A new pale rectangular patch crosses the slab front." };
    expect([showsPatch(t), showsPatch(seam), showsPatch({ ...t, again: "The thumb is wrong", before: ["a sharp horizontal splice cuts across the suit"] }), showsPatch({ ...seam, whole: true }), showsPatch({ ...t, again: "Her arm hangs on the wrong side" })]).toEqual([false, true, true, false, false]);
    const run = { id: "sb1", converter: "ffmpeg", pane_count: 5, sb_rev: 1, env_rev: 0, references: [] } as any;
    const brief = ticketBrief(run, seam);
    expect(brief).toContain("NO PATCH");
    expect(brief).toContain("The last image was REJECTED: Slate folds");
    expect(brief).toContain("`ffmpeg -y -loglevel error -i <generated> -vf scale=1600:900 -frames:v 1 -q:v 2");
    expect(brief).not.toContain("maskedmerge");
  });

  it("gives crop+overlay commands for each converter, the run's own first", () => {
    const t: any = { orig_path: "p/a.png", width: 200, height: 100, rects: [[10, 10, 50, 40], [100, 20, 150, 90]] };
    const all = compositeCommands({ converter: null } as any, t, "g.png", "o.jpg");
    expect(all).toHaveLength(3);
    expect(all[0]).toMatch(/^magick p\/a\.png \( g\.png -resize 200x100! \) \( -size 200x100 xc:black/);
    expect(all[0]).toMatch(/-draw "rectangle 12,12 47,37"/);
    expect(all[2]).toMatch(/drawbox=x=12:y=12:w=36:h=26:color=white:t=fill.*gblur=sigma=.*maskedmerge/);
    // The original never goes through RGB, nor does an older JPEG of the pane (1.25.16).
    expect(all[2]).toContain("[0:v]format=yuvj444p,setrange=full[o];");
    expect(all[2]).toContain("[1:v]scale=200:100:flags=lanczos,format=gbrp,scale=flags=accurate_rnd");
    expect(compositeCommands({ converter: "ffmpeg" } as any, t, "old.jpg", "o.jpg")[0]).toContain("[1:v]scale=200:100:flags=lanczos,format=yuvj444p,setrange=full[e];");
    expect(all[2]).toMatch(/-q:v 2 -pix_fmt yuvj444p o\.jpg$/);
    expect(compositeCommands({ converter: "ffmpeg" } as any, t, "g.png", "o.jpg")[0]).toMatch(/^ffmpeg/);
  });
});
