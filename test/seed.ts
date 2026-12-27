// A run on the fake host, driven through the real tools, so the flow tests
// exercise the same code paths a live session does: start → set panes →
// phase review → reviewer briefs.

import { expect } from "vitest";
import { withExample } from "./example";
import { PNG_1X1, runHost, setHandlers } from "./fakeHost";
import { dispatch } from "../src/lib";
import { getLedger, getRun, getReview, getSessionIndex, listReviews, putReview } from "../src/store";
/// Session ids used by the tests. The orchestrator's is `s1`: the fake host
/// numbers the sessions it creates.
export const USER = { sessionId: "user-1" };
export const ORC = { sessionId: "s1" };

export type Host = ReturnType<typeof runHost>;

export const PANE_LABELS = ["S4-01", "S4-02", "S4-03", "S4-04", "S4-05"];

export function paneFiles(labels = PANE_LABELS): Record<string, string> {
  const files: Record<string, string> = {
    "manuscript/ch4.md": Buffer.from("MARA: Seal it.").toString("base64"),
  };
  for (const l of labels) files[`boards/ch4/${l}.png`] = PNG_1X1;
  return files;
}

/// Call a tool the way core does, through the hook dispatch, and return its
/// result value. A refused call comes back as `{ error }`, exactly as the
/// agent sees it.
export function call(tool: string, args: any, context: any = ORC): any {
  args = withExample(tool, args);
  const out = JSON.parse(dispatch("mcp.tool.invoke", { tool, arguments: args, context }));
  if (out.verdict === "cancel") return { error: `cancelled: ${out.reason}` };
  return out.payload;
}

/// A tool call that must be accepted; returns its result.
export function ok(tool: string, args: any, context: any = ORC): any {
  const r = call(tool, args, context);
  expect(r?.error, `${tool} was refused: ${r?.error}`).toBeUndefined();
  return r;
}

/// A tool call that must be refused; returns its error message.
export function err(tool: string, args: any, context: any = ORC): string {
  const r = call(tool, args, context);
  expect(typeof r?.error, `${tool} was accepted: ${JSON.stringify(r).slice(0, 200)}`).toBe("string");
  return r.error as string;
}
/// The orchestrator records an owner's fix: `sbr_submit_change` citing every
/// open (or needs-decision) ledger entry on the panes it names, as the tool
/// requires of the orchestrator.
export function recordFix(args: Record<string, any>, context: any = ORC): any {
  const runId = (args.run_id as string) || getSessionIndex(context.sessionId)?.run_id || "";
  const panes: number[] = Array.isArray(args.panes) ? args.panes : [];
  const ledger_ids = Object.values(getLedger(runId).entries)
    .filter((e) => (e.status === "open" || e.status === "needs-decision") && panes.includes(e.pane))
    .map((e) => e.id);
  return ok("sbr_submit_change", ledger_ids.length ? { ...args, ledger_ids } : args, context);
}

export interface Seeded {
  host: Host;
  runId: string;
  labels: string[];
}

/// A run in `intake` with its orchestrator session, no panes yet.
/// `autonomous` defaults to FALSE here: the tests written before 1.10.0 hold
/// the owner-driven flow, which `settings.autonomous: false` keeps exactly.
/// The autonomous flow has its own tests (autonomous*.test.ts).
export function seedRun(opts: { roles?: string[]; batchWindowSec?: number; roundCap?: number; labels?: string[]; autonomous?: boolean; settings?: Record<string, unknown> } = {}): Seeded {
  const labels = opts.labels ?? PANE_LABELS;
  const host = runHost({}, paneFiles(labels));
  setHandlers(host.handlers);
  const started = ok(
    "sbr_start",
    {
      folder_id: "f1",
      title: "Chapter 4 — Airlock",
      manuscript: "manuscript/ch4.md",
      storyboard_source: "boards/ch4",
      settings: {
        roles: opts.roles ?? ["dialogue", "anatomy"],
        batchWindowSec: opts.batchWindowSec ?? 60,
        roundCap: opts.roundCap ?? 3,
        autonomous: opts.autonomous ?? false,
        ...(opts.settings ?? {}),
      },
    },
    USER,
  );
  return { host, runId: started.run.id, labels };
}

/// Register the panes (one image each) as the orchestrator does.
export function setPanes(seeded: Seeded): any {
  return ok("sbr_set_panes", {
    panes: seeded.labels.map((label) => ({ label, image: `boards/ch4/${label}.png` })),
  });
}

/// Start round 1 and return its review id.
export function startFull(seeded: Seeded): string {
  const r = ok("sbr_phase", { phase: "review" });
  expect(r.review.kind).toBe("full");
  return r.review.id as string;
}

/// A run with panes registered and round 1 running.
export function seedReviewing(
  opts: Parameters<typeof seedRun>[0] = {},
): Seeded & { reviewId: string } {
  const seeded = seedRun(opts);
  setPanes(seeded);
  const reviewId = startFull(seeded);
  return { ...seeded, reviewId };
}

/// A reviewer session id for a role (one fresh session per role per review).
export function reviewerSid(role: string, round = 1): { sessionId: string } {
  return { sessionId: `rev-${role}-${round}` };
}

/// Brief a role, then walk every pane in its scope: `findings` maps a pane
/// index to the finding to report there.
export function reviewRole(
  reviewId: string,
  role: string,
  opts: {
    round?: number;
    findings?: Record<number, { severity?: string; message: string; ledger_id?: string }>;
    report?: Record<string, unknown>;
    skipReport?: boolean;
  } = {},
): { sid: { sessionId: string }; brief: any } {
  const sid = reviewerSid(role, opts.round ?? 1);
  const brief = ok("sbr_brief", { review_id: reviewId, role }, sid);
  for (const pane of brief.review.scope as number[]) {
    ok("sbr_pane_start", { pane }, sid);
    const f = opts.findings?.[pane];
    if (f) {
      const r = ok(
        "sbr_finding",
        {
          pane,
          severity: f.severity ?? "MAJOR",
          message: f.message,
          ...(f.ledger_id ? { ledger_id: f.ledger_id } : {}),
        },
        sid,
      );
      if (r.sweep) clearSweep(reviewId, r.sweep, sid);
    }
    ok("sbr_pane_done", { pane, result: f ? "finding" : "clear" }, sid);
  }
  if (!opts.skipReport) {
    ok("sbr_report", { review_id: reviewId, data: opts.report ?? { headline: `${role} done` } }, sid);
  }
  return { sid, brief };
}

/// Answer every pane an issue sweep asks with `same: false` (the neighbours
/// are clean), so a flow test that is not about the sweep can report.
export function clearSweep(reviewId: string, sweep: { finding_id: string; panes: number[] }, sid: { sessionId: string }): void {
  for (const pane of sweep.panes) {
    ok("sbr_sweep", { review_id: reviewId, finding_id: sweep.finding_id, pane, same: false }, sid);
  }
}

/// Read helpers (straight out of the fake store, so a test can assert on the
/// documents the plugin actually wrote).
export function run(runId: string) {
  const r = getRun(runId);
  expect(r, `run ${runId} is not stored`).not.toBe(null);
  return r!;
}

export function review(runId: string, reviewId: string) {
  const r = getReview(runId, reviewId);
  expect(r, `review ${reviewId} is not stored`).not.toBe(null);
  return r!;
}

export function reviews(runId: string) {
  return listReviews(run(runId));
}

/// Move a batching review's deadline into the past, the way the clock would.
/// The flow engine only ever compares the deadline with `Date.now()`, so this
/// is exactly what waiting out the window does.
export function expireBatchWindow(runId: string, reviewId: string): void {
  const r = review(runId, reviewId);
  r.batch_deadline = Date.now() - 1000;
  putReview(r);
}

/// The last message the plugin sent to a session (ES2020 has no `at`).
export function lastSent(host: Host): { session_id: string; text: string } {
  expect(host.sent.length, "no message was sent to any session").toBeGreaterThan(0);
  return host.sent[host.sent.length - 1];
}
/// Every pending resolution is agreed by the session that filed its entry
/// (docs/WRITER.md, Originating-Reviewer Agreement): what a cooperative
/// originator does with the change review's "fixed" proposals. Returns the
/// ledger ids it agreed.
export function agreeAll(runId: string, ids?: string[]): string[] {
  const done: string[] = [];
  for (const e of Object.values(getLedger(runId).entries)) {
    const p = e.pending_resolution;
    if (!p || (ids && !ids.includes(e.id))) continue;
    const sid = e.originator?.session_id;
    expect(sid, `${e.id} has no originator session`).toBeTruthy();
    ok("sbr_room_post", { channel: e.id, kind: "agree", proposal: p.id, text: "Checked the pane again: it is fixed." }, { sessionId: sid });
    done.push(e.id);
  }
  return done;
}
