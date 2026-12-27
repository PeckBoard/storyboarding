// The history of a pane (docs/WRITER.md, Pane History): every image it had and
// every one that was tried, why each was accepted or rejected, and the findings
// on it. Read from the fix desk's tickets, so it covers runs from before it.
//
// A pane's versions: its first drawing; then every ticket that handed an image
// in, by time; and, where the pane changed in another way (a redraw by the
// artist, a new file), the image that is there.

import { drawExample, exampleOf } from "./examples";
import { type FixTicket, findTicket, roundIds, roundKey, ticketKey } from "./fixdesk";
import { guidePicture } from "./guides";
import { readFileBase64 } from "./host";
import { isLegacyRound } from "./legacy";
import { getLedgerEntry, ledgerLite, readShards, rget } from "./records";
import { workDir } from "./runs";
import { getDoc, getDrawing, getImageMeta, getPanes, getReview, getShotPlan, putDoc, readImage, requireRun } from "./store";
import { type TargetView, targetPicture, targetView } from "./target";
import { type Run, isLive, roleName } from "./types";
import { argsOf, optString, paneArg } from "./validate";

export type VersionStatus = "first" | "redrawn" | "accepted" | "rejected" | "near" | "proposed";

export interface PaneVersion {
  n: number;
  status: VersionStatus;
  current: boolean;
  sha: string;
  path: string | null;
  at: string | null;
  ticket_id: string | null;
  /// Who decided, in one word: arbiter, owner.
  by: string | null;
  reason: string;
  /// The version this one was made from, and the image the pane had then.
  before: string | null;
  edit_of: number | null;
  /// A picture of what was expected exists.
  expected: boolean;
  /// That picture is drawn again now; what the artist got may have differed.
  redrawn_guide: boolean;
  review: string | null;
  asks: { ledger_id: string; role: string; severity: string; message: string; fixed: boolean }[];
  points: string;
  /// When the owner chose it over the others (userActions.ts `useVersion`).
  chosen: string | null;
}

export interface PaneHistory {
  run_id: string;
  pane: number;
  label: string;
  pane_count: number;
  row: { beat: string; action: string } | null;
  versions: PaneVersion[];
  tries: { waiting: number };
  /// The owner may choose another version now: the run stands still.
  can_choose: boolean;
  findings: { ledger_id: string; role: string; severity: string; status: string; message: string; note: string; example: string | null; asked_in: number[] }[];
  findings_cut: number;
  /// What the reviewers agreed (or are agreeing) the next image must show.
  target: TargetView | null;
}

/// The owner's choices of a pane's version, oldest first: guide/<run>:chosen:<pane>.
export interface Choice {
  sha: string;
  at: string;
  by: string;
  /// The findings it settled.
  fixed: string[];
}

export function choicesOf(runId: string, pane: number): Choice[] {
  const v = getDoc("guide", `${runId}:chosen:${pane}`);
  return Array.isArray(v?.items) ? (v.items as Choice[]) : [];
}

export function putChoices(runId: string, pane: number, items: Choice[]): void {
  putDoc("guide", `${runId}:chosen:${pane}`, { items: items.slice(-30) });
}

/// Most findings of one pane listed.
const MAX_FINDINGS = 80;

/// The tickets of one pane, oldest first, without reading the others: a ticket's
/// id names its pane (`FX-<review>-<pane>…`).
export function paneTickets(run: Run, pane: number, label: string): { ticket: FixTicket; review_id: string }[] {
  const out: { ticket: FixTicket; review_id: string }[] = [];
  const mine = new RegExp(`^FX-[^-]+-${pane}(-|$)`);
  for (const id of roundIds(run.id)) {
    const key = roundKey(run.id, id);
    const head = rget("fixdesk", key);
    if (!head) continue;
    if (isLegacyRound(head)) {
      for (const t of (head.tickets ?? []) as FixTicket[]) if (t.label === label) out.push({ ticket: t, review_id: id });
      continue;
    }
    for (const r of readShards("fixdesk", key).rows.flat()) {
      if (typeof r?.tid !== "string" || !mine.test(r.tid)) continue;
      const t = rget("fixdesk", ticketKey(run.id, id, r.tid)) as FixTicket | null;
      if (t && t.label === label) out.push({ ticket: t, review_id: id });
    }
  }
  const when = (t: FixTicket) => t.proposal?.at ?? t.decided?.at ?? "";
  return out.map((x, i) => ({ x, i })).sort((a, b) => (when(a.x.ticket) < when(b.x.ticket) ? -1 : when(a.x.ticket) > when(b.x.ticket) ? 1 : a.i - b.i)).map((o) => o.x);
}

function whoDecided(by: string | undefined): string | null {
  if (!by) return null;
  return by.startsWith("the arbiter") ? "arbiter" : by.startsWith("user") ? "owner" : by;
}

export function paneHistory(run: Run, pane: number): PaneHistory {
  const panes = getPanes(run.id, run.sb_rev);
  const p = panes[pane];
  if (!p) throw new Error(`run ${run.id} has no pane ${pane}`);
  const tickets = paneTickets(run, pane, p.label);
  const rows = ledgerLite(run.id).filter((e) => e.pane === pane);
  const byId = new Map(rows.map((e) => [e.id, e]));
  const current = p.image ?? null;
  const versions: PaneVersion[] = [];
  const nOf = new Map<string, number>();
  const chosen = new Map(choicesOf(run.id, pane).map((c) => [c.sha, c.at]));
  const add = (v: Omit<PaneVersion, "n" | "current" | "chosen">) => {
    versions.push({ n: versions.length + 1, current: false, chosen: chosen.get(v.sha) ?? null, ...v });
    nOf.set(v.sha, versions.length);
  };
  const plain = (sha: string, path: string | null, at: string | null) =>
    add({ status: versions.length ? "redrawn" : "first", sha, path, at, ticket_id: null, by: null, reason: "", before: null, edit_of: null, expected: false, redrawn_guide: false, review: null, asks: [], points: "" });
  const reviews = new Map<string, string>();
  for (const { ticket: t, review_id } of tickets) {
    if (!t.proposal) continue;
    if (!nOf.has(t.orig_sha)) plain(t.orig_sha, t.orig_path, null);
    if (!reviews.has(review_id)) reviews.set(review_id, getReview(run.id, review_id)?.label ?? "");
    const status: VersionStatus = t.status === "accepted" ? "accepted" : t.status === "rejected" ? (t.decided?.near ? "near" : "rejected") : "proposed";
    add({
      status,
      sha: t.proposal.sha,
      path: t.proposal.path,
      at: t.proposal.at,
      ticket_id: t.id,
      by: whoDecided(t.decided?.by),
      reason: t.decided?.note ?? "",
      before: t.start?.sha ?? t.orig_sha,
      edit_of: t.start ? (nOf.get(t.start.sha) ?? null) : null,
      expected: t.kind === "limb" ? !!t.pose : !!t.mock,
      redrawn_guide: !t.guide_env,
      review: reviews.get(review_id) || null,
      asks: t.asks.map((a) => ({ ledger_id: a.ledger_id, role: roleName(a.role), severity: a.severity, message: byId.get(a.ledger_id)?.message ?? a.message, fixed: ["fixed", "resolved-by-evidence"].includes(byId.get(a.ledger_id)?.status ?? "") })),
      points: t.points ?? "",
    });
  }
  if (current && !nOf.has(current)) plain(current, p.image_path ?? null, getDrawing(run.id)?.drawn?.[p.label]?.at ?? null);
  // The same image twice (handed in again) is current once: the newest.
  const last = [...versions].reverse().find((v) => v.sha === current);
  if (last) last.current = true;
  const RANK: Record<string, number> = { BLOCKER: 0, MAJOR: 1, MINOR: 2 };
  const open = (s: string) => s === "open" || s === "needs-decision";
  const list = [...rows].sort((a, b) => Number(open(b.status)) - Number(open(a.status)) || RANK[a.severity] - RANK[b.severity] || (a.id < b.id ? 1 : -1));
  const row = getShotPlan(run.id, Number(run.shot_plan_rev) || 0)?.find((x) => x.id === p.label) ?? null;
  return {
    run_id: run.id,
    pane,
    label: p.label,
    pane_count: panes.length,
    row: row ? { beat: row.beat, action: row.action } : null,
    versions,
    can_choose: !isLive(run),
    tries: { waiting: tickets.filter((x) => x.ticket.status === "queued" || x.ticket.status === "briefed").length },
    findings: list.slice(0, MAX_FINDINGS).map((e) => ({
      ledger_id: e.id,
      role: roleName(e.role),
      severity: e.severity,
      status: e.status,
      message: e.message,
      note: getLedgerEntry(run.id, e.id)?.note ?? "",
      example: exampleOf(run, e)?.kind ?? null,
      asked_in: versions.filter((v) => v.asks.some((a) => a.ledger_id === e.id)).map((v) => v.n),
    })),
    findings_cut: Math.max(0, list.length - MAX_FINDINGS),
    target: targetView(run, pane, current),
  };
}

/// What was expected of a ticket's image, on the set plan of then.
export function expectedOf(run: Run, ticketId: string): { base64: string; note: string } | null {
  const { round, ticket } = findTicket(run.id, ticketId);
  const rev = ticket.guide_env ?? getReview(run.id, round.review_id)?.env_rev ?? 0;
  const pic = guidePicture({ ...run, env_rev: rev || Number(run.env_rev) || 0 }, ticket);
  return pic ? { base64: pic.base64, note: pic.note } : null;
}

// ── The page ────────────────────────────────────────────────────────────────

export function historyRoute(id: string, pane: string | undefined): PaneHistory {
  const run = requireRun(id);
  const n = Number(pane);
  if (!Number.isInteger(n) || n < 0) throw new Error("pane must be a pane index");
  return paneHistory(run, n);
}

/// The expected picture of a ticket, or the example of a finding.
export function guideRoute(id: string, ticket: string | undefined, ledger: string | undefined, target?: string, version?: string): Record<string, unknown> {
  const run = requireRun(id);
  if (target !== undefined && target !== "") {
    const pane = Number(target);
    if (!Number.isInteger(pane) || pane < 0) throw new Error("target must be a pane index");
    return { ...targetPicture(run, pane, version ? Number(version) : null), mime: "image/png" };
  }
  if (ticket) {
    const pic = expectedOf(run, ticket);
    if (!pic) throw new Error(`ticket ${ticket} has no expected picture`);
    return { ...pic, mime: "image/png" };
  }
  const e = ledger ? ledgerLite(run.id).find((x) => x.id === ledger) : null;
  if (!e) throw new Error("ticket or ledger is required");
  const pic = drawExample(run, e);
  if (!pic) throw new Error(`${e.id} has no example picture`);
  return { ...pic, ...(pic.base64 ? { mime: "image/png" } : {}) };
}

// ── sbr_history ─────────────────────────────────────────────────────────────

export function toolHistory(args: any, context: any, runOf: (a: Record<string, any>, context: any) => { run: Run; role: string | null }): unknown {
  const a = argsOf(args, ["run_id", "pane", "version", "picture"]);
  const { run, role } = runOf(a, context);
  if (role === "cold_read") throw new Error("the cold reader judges the boards only, not their history");
  const pane = paneArg(a, "pane", Math.max(1, run.pane_count));
  const h = paneHistory(run, pane);
  if (a.version === undefined || a.version === null) {
    return { ...h, next: "Look at one with version: n. picture: \"expected\" shows what its image was compared with, \"given\" the file the artist painted over." };
  }
  const v = h.versions.find((x) => x.n === a.version);
  if (!v) throw new Error(`version must be from 1 to ${h.versions.length}`);
  const want = optString(a, "picture", 20) || "image";
  if (want === "image") {
    const img = readImage(v.sha);
    if (!img) throw new Error(`the image of version ${v.n} is not stored`);
    return { pane, label: h.label, ...v, _image_base64: img.base64, _image_mime: img.meta.mime };
  }
  if (want !== "expected" && want !== "given") throw new Error("picture must be image, expected or given");
  if (!v.ticket_id) throw new Error(`version ${v.n} was made from the shot row, not from a guide`);
  if (want === "given") {
    const at = `${workDir(run.id)}/guides/${v.ticket_id}`;
    for (const path of [`${at}-base.png`, `${at}-plate.png`]) {
      try {
        const f = readFileBase64(path);
        if (f.base64 && !f.truncated) return { pane, label: h.label, version: v.n, picture: "given", file: path, note: "The file the artist painted over.", _image_base64: f.base64, _image_mime: "image/png" };
      } catch (_e) {
        // the other one, or none
      }
    }
    throw new Error(`no guide file of ${v.ticket_id} is left; it may have been an edit of ${v.before && nameOf(h, v.before)}`);
  }
  const pic = expectedOf(run, v.ticket_id);
  if (!pic) throw new Error(`version ${v.n} was made without a guide picture`);
  return { pane, label: h.label, version: v.n, picture: "expected", note: `${pic.note}${v.redrawn_guide ? " Drawn again now from the set plan of then: what the artist got may have differed; picture \"given\" is the file itself." : ""}`, _image_base64: pic.base64, _image_mime: "image/png" };
}

function nameOf(h: PaneHistory, sha: string): string {
  const v = h.versions.find((x) => x.sha === sha);
  return v ? `version ${v.n}` : getImageMeta(sha) ? "an earlier image" : "the drawing before it";
}
