// An autonomous run on the fake host (docs/WRITER.md, Autonomous Runs), driven
// through the real dispatch: every tool call and every turn end goes in the
// way core sends it. `dead` sessions cannot be reached, as if deleted.

import { expect } from "vitest";
import { API } from "../src/http";
import { dispatch } from "../src/lib";
import { arbiterSid } from "../src/report";
import { getReview, putReview } from "../src/store";
import { runHost, setHandlers } from "./fakeHost";
import { AUTONOMOUS_LINE } from "../src/prompt";
import { ORC, USER, clearSweep, err, ok as accepted, run } from "./seed";

/// What a session is told by a tool's answer, for `personWords`.
export const told: string[] = [];

/// `ok`, keeping what the answer tells the session to do.
export function ok(tool: string, args: any, context: any = ORC): any {
  const r = accepted(tool, args, context);
  for (const k of ["instructions", "next", "note", "ledger_note"]) if (typeof r?.[k] === "string") told.push(`${tool}: ${r[k]}`);
  return r;
}

/// The words of a text that ask for, relay to or wait for a person. The one
/// standing rule that forbids it is taken out first.
export function personWords(text: string): string[] {
  const rest = text.split(AUTONOMOUS_LINE).join(" ").replace(/Resumed by owner|Owner's note \(verbatim\):|the owner resumed this run/g, " ");
  return [...rest.matchAll(/ask_?user|[^.]{0,60}\b(?:owner|the user|a person|wait for (?:an )?(?:answer|approval))\b[^.]{0,40}/gi)].map((m) => m[0].trim());
}

/// Everything the plugin has said to any session of the run so far.
export function everySaid(s: Auto): string[] {
  return [...s.host.sent.map((m) => m.text), ...s.host.sessions.map((x) => String(x.input.system_prompt ?? "")), ...told];
}

export const LABELS = ["S4-01", "S4-02", "S4-03", "S4-04", "S4-05", "S4-06", "S4-07"];
export const FIX_MODEL = "codex:gpt-5-codex";

/// A header-only PNG of the given size, salted so each hashes differently.
export function png(w: number, h: number, salt: string): string {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return Buffer.concat([b, Buffer.from(salt)]).toString("base64");
}

export type Sid = { sessionId: string };

export interface Auto {
  host: ReturnType<typeof runHost>;
  runId: string;
  reviewId: string;
  dead: Set<string>;
  /// Events core would show of a session (`waitsForApproval`).
  events: Record<string, { kind: string; name?: string | null }[]>;
  /// Session id → last activity, when `list_sessions_brief` is to answer.
  alive: Map<string, string> | null;
}

export function seedAuto(opts: { roles?: string[]; roundCap?: number; fixModel?: string | null; settings?: Record<string, unknown> } = {}): Auto {
  const files: Record<string, string> = { "manuscript/ch4.md": Buffer.from("MARA: Seal it.").toString("base64") };
  for (const l of LABELS) files[`boards/ch4/${l}.png`] = png(100, 80, l);
  told.length = 0;
  const host = runHost({}, files);
  const s: Auto = { host, runId: "", reviewId: "", dead: new Set(), events: {}, alive: null };
  const models: any = (host.handlers.peckboard_list_models as any)({});
  host.handlers.peckboard_list_models = () => ({
    models: [...models.models, { id: FIX_MODEL, display_name: "Codex", provider: "codex", account_id: null, thinking: true, tier: 3 }],
  });
  const send = host.handlers.peckboard_orchestrate_send;
  host.handlers.peckboard_orchestrate_send = (i: any) => (s.dead.has(i.session_id) ? { error: "session not found" } : send(i));
  host.handlers.peckboard_session_events = ({ session_id, after_seq, limit }: any) => {
    const all = (s.events[session_id] ?? []).map((e, k) => ({ seq: k + 1, kind: e.kind, name: e.name ?? null }));
    return { events: all.filter((e) => e.seq > after_seq).slice(0, limit), latest_seq: all.length || null };
  };
  host.handlers.peckboard_list_sessions_brief = () => ({ sessions: [...(s.alive ?? new Map())].map(([session_id, last_activity]) => ({ session_id, last_activity })) });
  setHandlers(host.handlers);
  const started = ok(
    "sbr_start",
    {
      folder_id: "f1",
      title: "Ch4",
      manuscript: "manuscript/ch4.md",
      storyboard_source: "boards/ch4",
      settings: {
        roles: opts.roles ?? ["anatomy", "character"],
        batchWindowSec: 60,
        roundCap: opts.roundCap ?? 3,
        // Everybody at once; core.test.ts has the core reviewers first.
        core_first: false,
        // The arbiter judges images; signoff.test.ts has the reviewers do it.
        sign_off: false,
        ...(opts.fixModel === null ? {} : { fix_model: opts.fixModel ?? FIX_MODEL }),
        ...(opts.settings ?? {}),
      },
    },
    USER,
  );
  s.runId = started.run.id;
  ok("sbr_set_panes", { panes: LABELS.map((label) => ({ label, image: `boards/ch4/${label}.png` })) });
  s.reviewId = ok("sbr_phase", { phase: "review" }).review.id;
  return s;
}

export type F = { severity?: string; message: string; box?: number[]; fix?: string; ledger_id?: string };
export const BOX = [0.1, 0.1, 0.2, 0.2];

export function ended(sid: Sid | string, outcome = "completed", reason?: string): any {
  const session_id = typeof sid === "string" ? sid : sid.sessionId;
  return JSON.parse(dispatch("session.agent.ended", { session_id, outcome, reason })).payload;
}

/// One reviewer's whole part, its turn end included.
export function reviewAs(reviewId: string, role: string, sid: Sid, findings: Record<number, F[]> = {}, confirm = true): void {
  const brief = ok("sbr_brief", { review_id: reviewId, role }, sid);
  for (const pane of brief.review.scope as number[]) {
    ok("sbr_pane_start", { pane }, sid);
    for (const f of findings[pane] ?? []) {
      const r = ok("sbr_finding", { pane, severity: "MAJOR", fix: `fix ${f.message}`, ...f }, sid);
      if (r.sweep) clearSweep(reviewId, r.sweep, sid);
    }
    ok("sbr_pane_done", { pane, result: findings[pane]?.length ? "finding" : "clear" }, sid);
  }
  ok("sbr_report", { data: { headline: `${role} done` } }, sid);
  if (confirm) ended(sid);
}

export function post(path: string, body: any): { status: number; json: any } {
  const out = JSON.parse(dispatch("http.request.authed", { method: "POST", path: `${API}${path}`, query: "", body: JSON.stringify(body), user: { id: "u1" } }));
  return { status: out.payload.status, json: JSON.parse(out.payload.body) };
}

export function get(path: string, query = ""): any {
  const out = JSON.parse(dispatch("http.request.authed", { method: "GET", path: `${API}${path}`, query, user: { id: "u1" } }));
  expect(out.payload.status, out.payload.body.slice(0, 300)).toBe(200);
  return JSON.parse(out.payload.body);
}

export function timer(): any {
  return JSON.parse(dispatch("timer.tick", { now: new Date().toISOString() })).payload;
}

/// The run's arbiter as a tool caller.
export function arb(s: Auto): Sid {
  const sid = arbiterSid(s.runId);
  expect(sid, "the run has no arbiter session").toBeTruthy();
  return { sessionId: sid! };
}

/// Look at what a case names, as its instructions say.
export function look(c: any, sid: Sid): void {
  for (const l of c.look_at) ok("sbr_pane_image", { pane: l.pane }, sid);
  if (c.fix_image) ok("sbr_pane_image", { pane: c.fix_image.pane, fix: c.fix_image.ticket }, sid);
  if (c.fix_image?.expected) ok("sbr_pane_image", { pane: c.fix_image.pane, guide: c.fix_image.ticket }, sid);
  if (c.kind === "plan" && c.expected) ok("sbr_set_mock", { pane: Number(c.case_id.split(":")[1]) }, sid);
}

/// The arbiter works its queue: `rule` answers the decision for each case.
/// Its turn ends when it is told to; returns the kinds it decided.
export function arbitrate(s: Auto, rule: (c: any) => Record<string, unknown>, max = 60): string[] {
  const done: string[] = [];
  for (let k = 0; k < max; k++) {
    const sid = arb(s);
    const n = ok("sbr_arbiter_next", {}, sid);
    if (!n.case) {
      ended(sid);
      if (!n.waiting) return done;
      continue;
    }
    look(n.case, sid);
    const said = rule(n.case);
    if (n.case.kind === "plan" && said.decision === "drawing" && !said.must_change) said.must_change = "- The hatch is left of Mara.\n- One raised rail, in front of her.";
    const checks = said.decision === "accept" && n.case.fix_image?.checks ? { checks: Object.fromEntries(n.case.fix_image.checks.map((q: any) => [q.key, { ok: true, saw: "as the expected picture has it" }])) } : {};
    ok("sbr_arbiter_decide", { case_id: n.case.case_id, evidence: n.case.evidence, reason: "The pane shows it plainly, against the sheet.", ...checks, ...said }, sid);
    done.push(n.case.kind);
    if (run(s.runId).status !== "reviewing") return done;
  }
  throw new Error("the arbiter's queue never emptied");
}

/// A right hand on the pane, for a body-part ticket or an anatomy finding.
export const HAND_POSE = {
  figures: [{ height: 1.2, joints: { r_wrist: [0.2, 0.3] }, hands: { r: { dir: [0, 1, 0], palm: [0, 0, 1], curl: [0.2, 0.2, 0.3, 0.3, 0.4] } }, parts: ["r_hand"] }],
  cover: [[[0.1, 0.1], [0.3, 0.1], [0.3, 0.3], [0.1, 0.3]]],
};

/// The batch window runs out and the page (or the timer) ticks.
export function expireWindow(s: Auto, reviewId: string): void {
  const r = getReview(s.runId, reviewId)!;
  r.batch_deadline = Date.now() - 1000;
  putReview(r);
  timer();
}

/// The findings reviewer sets every open entry it is shown.
export function triage(s: Auto, reviewId: string, sid: Sid, set: (e: any) => { status: string; note?: string }): void {
  // Batch after batch (a real run gives each to a fresh session).
  for (let n = 0; n < 50; n++) {
    const brief = ok("sbr_brief", { review_id: reviewId, role: "findings_reviewer" }, sid);
    for (const e of brief.ledger) {
      if (e.status !== "open" || e.pending_resolution) continue;
      ok("sbr_ledger_update", { ledger_id: e.ledger_id, note: "Compared with the sheet.", ...set(e) }, sid);
    }
    if (!brief.batch?.waiting) return;
  }
}

export { ORC, USER, err, run };
