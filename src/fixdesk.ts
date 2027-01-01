// The fix desk (docs/WRITER.md, Fix Desk). Reviewers file findings with a
// `box` and a `fix`; they do not draw. After a review is done and the
// findings reviewer has set the ledger (or when the orchestrator calls
// `sbr_fix_desk_start`), the plugin opens ONE fix-desk session per review
// round on an image model (write mode: the artist model or settings.fix_model;
// review mode: settings.fix_model, else the desk is skipped with a note).
//
// Every OPEN finding with a box whose severity is in `settings.fix_severities`
// (default FIX_SEVERITIES: BLOCKER, MAJOR and MINOR) gets a fix image; `RESTAGE:`
// findings go to a full redraw (in write mode the plugin sends them to the
// artist itself after triage, `autoRedrawRestage`), computed findings to the
// environment. The findings are grouped by pane into one TICKET per pane — the
// coordination point when several reviewers flag the same pane. The desk
// works one ticket per turn (like the artist): look at the pane, generate an
// edited image, composite ONLY the union of the ticket's padded boxes onto the
// ORIGINAL pane with the run's converter, hand it in with `sbr_fix_proposed`.
// Conflicting asks go to the owner with `sbr_fix_conflict` (needs-decision).
//
// In an autonomous run the ARBITER accepts or rejects a proposal, through the
// same code (`acceptTicket` / `rejectTicket`); whoever acts first wins.
//
// The owner accepts or rejects per ticket on the page; no session can (the
// orchestrator's `sbr_fix_accept` is refused: it orchestrates, it does not decide).
// the fixed pane, and every accept while the change review it started is
// still batching joins that ONE change, so the change review re-checks the
// fixed panes ± 1 as normal. A reject closes the ticket; its findings stay
// open.
//
//   fixdesk/<run>                    { review_ids }: the rounds, oldest first
//   fixdesk/<run>:<review>           round head: FixRound without its tickets,
//                                    plus { layout: 2, shards }
//   fixdesk/<run>:<review>:idx:<n>   { rows: { tid }[] }: ticket order
//   fixdesk/<run>:<review>/<tid>     one FixTicket
//
// A round written before 1.8.0 is ONE document holding every ticket: it is
// read as it is, and its run is read-only until the owner migrates it
// (legacy.ts, migrate.ts).

import { exampleLines } from "./examples";
import { envScope, submitChange, tick } from "./flow";
import { decidedArtFix } from "./threads";
import { workable } from "./core";
import { objectLines } from "./objects";
import { autoRedrawRestage, latestFinding } from "./writeTools";
import { orchestrateCreateSession, orchestrateSend, orchestrateTerminate, readFileBase64 } from "./host";
import { imageSize, contentId } from "./image";
import { computeScope, unionScope } from "./rules";
import { workDir } from "./runs";
import { registerPanes, runOfSession, callerOf } from "./sessionTools";
import {
  appendActivity,
  clearSessionIdle,
  clip,
  getChange,
  getDoc,
  getDrawing,
  getEnv,
  getImageMeta,
  getPanes,
  getReview,
  getSessionIndex,
  listReviews,
  nowIso,
  putChange,
  putDoc,
  putDrawing,
  putImage,
  putReview,
  putRun,
  putSessionIndex,
  requireRun,
  StorageError,
} from "./store";
import { arbiterApply, requestLedgerStatus } from "./room";
import { AUTONOMOUS_LINE, coverLines } from "./prompt";
import { type Review, type ReviewerRole, type Run, type Severity, LIMITS, decider, isAutonomous, isLedgerSettled, isLive, runMode } from "./types";
import { argsOf, optString, reqString, str } from "./validate";
import { LAYOUT, type Op, batchDigests, commitOrdered, findingRows, findingsById, findingsLite, getLedgerEntry, ledgerLite, ledgerLiteMap, putFindings, readShards, rget, saveLedgerEntry, shortHash } from "./records";
import type { Finding } from "./types";
import { LEGACY_MESSAGE, isLegacyRound } from "./legacy";
import { buildPaneTickets, extended, paneFacts } from "./rounds";
import { MASK_AND_MERGE, ORIGINAL, SAVE, editToYuv } from "./merge";
import { blockSteps, isBlockTicket, isLimbAsk, limbBrief, limbCommands } from "./guides";
import type { PoseGuide } from "./mannequin";
import { errMsg } from "./verdict";

export const FIXDESK = "fixdesk";
/// Severities that get a fix image.
export const FIX_SEVERITIES: readonly Severity[] = ["BLOCKER", "MAJOR", "MINOR"];

/// The severities this run paints fixes for (settings.fix_severities narrows
/// the default).
export function fixSeveritiesOf(run: Run): readonly Severity[] {
  const own = run.settings?.fix_severities;
  return Array.isArray(own) && own.length ? own : FIX_SEVERITIES;
}
/// Padding around each box, as a share of the pane's width / height.
export const FIX_PAD = 0.04;
/// Silent fix-desk turns before the desk stops (the first after a brief is
/// the image turn, as for the artist).
export const FIX_IDLE_ENDS = LIMITS.artistIdleEnds;
/// Tickets in a row a desk may hand nothing in for before its round stops.
export const GIVE_UP_ROW = 3;

export interface FixAsk {
  ledger_id: string;
  role: ReviewerRole;
  severity: Severity;
  message: string;
  fix: string;
  box: [number, number, number, number];
}

export interface FixProposal {
  path: string;
  sha: string;
  width: number;
  height: number;
  /// Whether the pixels outside the padded boxes were checked unchanged. The
  /// plugin cannot decode PNG/JPEG pixels (src/image.ts reads headers only),
  /// so this is false: only the dimensions are verified.
  verified_outside: boolean;
  at: string;
}

/// An object with a sheet that the pane of a ticket shows (objects.ts).
export interface TicketObject {
  id: string;
  name: string;
}

export type TicketStatus = "queued" | "briefed" | "proposed" | "accepted" | "rejected" | "conflict";

export interface FixTicket {
  id: string;
  pane: number;
  label: string;
  /// The storyboard revision and the original pane image the ticket is for.
  sb_rev: number;
  orig_sha: string;
  orig_path: string;
  width: number;
  height: number;
  asks: FixAsk[];
  /// The padded boxes in pixels, [x0, y0, x1, y1] (x1/y1 exclusive).
  rects: [number, number, number, number][];
  status: TicketStatus;
  proposal: FixProposal | null;
  conflicts: { ledger_ids: string[]; note: string; at: string; decided?: { by: string; keep: string[]; note: string; at: string } }[];
  /// `near`: rejected, but its layout is right (the arbiter); the camera and
  /// places it was made for (`viewKey`).
  decided: { by: string; at: string; note: string; near?: string } | null;
  /// More fix rounds (rounds.ts): the whole pane is redrawn, not its boxes.
  whole?: boolean;
  /// Fixes guided by pictures (guides.ts). `limb`: only a body part is painted
  /// again, over the mannequin of `pose`. `mock`: the set mock is compared.
  kind?: "limb";
  pose?: PoseGuide;
  absent?: string[];
  /// What the image has to get right, by the arbiter (rounds.ts `decideSide`).
  points?: string;
  mock?: boolean;
  /// The set plan its image was made from, for the pane's history (history.ts).
  guide_env?: number;
  /// The extra rounds (`extension.at`) it was made in: images are counted per pane.
  ext?: string;
  /// Anatomy asks that wait for this ticket's image; and why the image before
  /// this one was rejected.
  rest?: FixAsk[];
  again?: string;
  /// Why the images before that one were rejected, newest first.
  before?: string[];
  /// A rejected image that was nearly right: this ticket edits it.
  /// `current`: the image is the pane's own drawing (`editOfCurrent`).
  start?: { ticket: string; path: string; sha: string; why: string; current?: true };
  /// The pose of the last try, to start from.
  hint?: PoseGuide;
  /// An accepted drawing of the same room, for how the set looks (rounds.ts).
  anchor?: { pane: number; label: string; path: string };
  /// The objects with a sheet that the pane shows (objects.ts).
  objects?: TicketObject[];
  /// What the accepted image lost that was right before it (the arbiter's word),
  /// and what the next image of the pane brings back because of that.
  lost?: string;
  restore?: string;
  /// What the reviewers say of its image (signoff.ts).
  signoff?: import("./signoff").SignOff;
  /// Sessions that stopped on this ticket without handing anything in.
  stalls?: number;
  /// The version of the pane's target picture the reviewers agreed on
  /// (target.ts): `points` and `hint` are its.
  target?: number;
}

export type RoundStatus = "working" | "done" | "stalled" | "skipped";

export interface FixRound {
  run_id: string;
  review_id: string;
  review_label: string;
  status: RoundStatus;
  model: string | null;
  session_id: string | null;
  current: string | null;
  tickets: FixTicket[];
  /// What was left out, one line each (RESTAGE, no box, minor-only …).
  notes: string[];
  /// The change the accepted tickets were recorded in, while its review batches.
  change_id: string | null;
  /// Tickets in a row the desk handed nothing in for (1.19.3): each is skipped,
  /// and only after GIVE_UP_ROW of them does the round stop.
  gave_up?: number;
  created_at: string;
  updated_at: string;
}

// ── Store ───────────────────────────────────────────────────────────────────

export function roundKey(runId: string, reviewId: string): string {
  return `${runId}:${reviewId}`;
}

export function ticketKey(runId: string, reviewId: string, ticketId: string): string {
  return `${runId}:${reviewId}/${ticketId}`;
}

export function roundIds(runId: string): string[] {
  const v = getDoc(FIXDESK, runId);
  return v && Array.isArray(v.review_ids) ? (v.review_ids as string[]) : [];
}

/// What `getRound` read, per ticket, so `putRound` writes only what changed.
const ROUND_BASE = Symbol("fixdesk.base");

/// A round with its tickets in order: the same shape in either layout.
export function getRound(runId: string, reviewId: string): FixRound | null {
  const key = roundKey(runId, reviewId);
  const head = rget(FIXDESK, key);
  if (!head || typeof head !== "object" || Array.isArray(head)) return null;
  if (isLegacyRound(head)) return head as FixRound;
  if (Number(head.layout) !== LAYOUT) return null;
  const base = new Map<string, string>();
  const tickets: FixTicket[] = [];
  for (const r of readShards(FIXDESK, key).rows.flat()) {
    if (!r || typeof r.tid !== "string") continue;
    const t = rget(FIXDESK, ticketKey(runId, reviewId, r.tid));
    if (!t || typeof t !== "object") continue;
    tickets.push(t as FixTicket);
    base.set(r.tid, JSON.stringify(t));
  }
  const { layout: _layout, shards: _shards, ...fields } = head;
  const round = { ...fields, tickets } as FixRound;
  Object.defineProperty(round, ROUND_BASE, { value: base, enumerable: false });
  return round;
}

/// Write a round: each changed or new ticket record, the head, then an index
/// row for each new ticket. One intent when it fits, else in that order (a
/// ticket is stored before the row that announces it).
export function putRound(round: FixRound): void {
  round.updated_at = nowIso();
  const key = roundKey(round.run_id, round.review_id);
  const sh = readShards(FIXDESK, key);
  if (isLegacyRound(sh.head)) throw new StorageError(LEGACY_MESSAGE);
  const indexed = new Set<string>();
  for (const r of sh.rows.flat()) if (r && typeof r.tid === "string") indexed.add(r.tid);
  const base: Map<string, string> | undefined = (round as any)[ROUND_BASE];
  const ids = new Set<string>();
  const ops: Op[] = [];
  for (const t of round.tickets) {
    if (ids.has(t.id)) throw new Error(`fix ticket ${t.id} appears twice in the round for ${round.review_id}`);
    ids.add(t.id);
    if (indexed.has(t.id) && base?.get(t.id) === JSON.stringify(t)) continue;
    ops.push({ op: "put", c: FIXDESK, k: ticketKey(round.run_id, round.review_id, t.id), d: t });
  }
  const { tickets: _tickets, ...fields } = round;
  ops.push({ op: "put", c: FIXDESK, k: key, d: { ...fields, layout: LAYOUT, shards: sh.rows.length } });
  const rowHead = { run_id: round.run_id, review_id: round.review_id, layout: LAYOUT, shards: 0 };
  for (const t of round.tickets) {
    if (!indexed.has(t.id)) ops.push({ op: "append", c: FIXDESK, base: key, field: "tid", row: { tid: t.id }, head: rowHead });
  }
  commitOrdered(round.run_id, `fix desk round ${round.review_id}`, ops);
  if (base) for (const t of round.tickets) base.set(t.id, JSON.stringify(t));
  const rounds = roundIds(round.run_id);
  if (!rounds.includes(round.review_id)) putDoc(FIXDESK, round.run_id, { review_ids: [...rounds, round.review_id] });
}

export function listRounds(runId: string): FixRound[] {
  return roundIds(runId)
    .map((id) => getRound(runId, id))
    .filter((r): r is FixRound => !!r);
}

/// The round and ticket a ticket id names.
export function findTicket(runId: string, ticketId: string): { round: FixRound; ticket: FixTicket } {
  const id = str(ticketId);
  if (!id) throw new Error("ticket_id is required");
  for (const round of listRounds(runId)) {
    const ticket = round.tickets.find((t) => t.id === id);
    if (ticket) return { round, ticket };
  }
  throw new Error(`ticket ${id} is not a fix ticket of run ${runId}`);
}

/// The fix desk is painting: the orchestrator is meant to wait.
export function fixDeskBusy(run: Run): boolean {
  return listRounds(run.id).some((r) => r.status === "working");
}

// ── Tickets (pure) ──────────────────────────────────────────────────────────

const RESTAGE = /^\s*(SB-F\d+:\s*)?RESTAGE:/i;

export function isRestage(message: string): boolean {
  return RESTAGE.test(message ?? "");
}

/// A 0–1 box padded by FIX_PAD on each side, in pixels, clipped to the pane.
export function paddedRect(
  box: [number, number, number, number],
  width: number,
  height: number,
  pad = FIX_PAD,
): [number, number, number, number] {
  const [x, y, w, h] = box;
  const x0 = Math.max(0, Math.floor((x - pad) * width));
  const y0 = Math.max(0, Math.floor((y - pad) * height));
  const x1 = Math.min(width, Math.ceil((x + w + pad) * width));
  const y1 = Math.min(height, Math.ceil((y + h + pad) * height));
  return [x0, y0, Math.max(x0 + 1, x1), Math.max(y0 + 1, y1)];
}

/// Is a pixel inside the union of the padded rects?
export function insideRects(rects: [number, number, number, number][], px: number, py: number): boolean {
  return rects.some(([x0, y0, x1, y1]) => px >= x0 && px < x1 && py >= y0 && py < y1);
}

/// The first pixel whose value differs OUTSIDE the padded rects, or null.
/// For decoded rasters (row-major, `channels` values per pixel); the plugin
/// itself cannot decode JPEG/PNG, so this is used where pixels are known.
export function changedOutside(
  before: ArrayLike<number>,
  after: ArrayLike<number>,
  width: number,
  height: number,
  channels: number,
  rects: [number, number, number, number][],
  tolerance = 0,
): [number, number] | null {
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      if (insideRects(rects, px, py)) continue;
      const i = (py * width + px) * channels;
      for (let c = 0; c < channels; c++) {
        if (Math.abs((before[i + c] ?? 0) - (after[i + c] ?? 0)) > tolerance) return [px, py];
      }
    }
  }
  return null;
}

/// Build the tickets of one review: its findings whose ledger entry is still
/// open, BLOCKER or MAJOR, with a box, not RESTAGE, not computed, grouped by
/// pane. Returns the tickets and a note per kind of finding left out.
///
/// An autonomous run adds the entries the arbiter kept open (`ruling`, not
/// routed yet) whichever review found them, asking for what it ruled.
/// `rulingsOnly`: those alone, for a round that already painted the rest.
export function buildTickets(run: Run, review: Review, rulingsOnly = false): { tickets: FixTicket[]; notes: string[] } {
  const ledger = ledgerLiteMap(run.id);
  const severities = fixSeveritiesOf(run);
  const reviewPanes = getPanes(run.id, review.sb_rev);
  const current = getPanes(run.id, run.sb_rev);
  const notes: string[] = [];
  const left = { restage: [] as string[], nobox: [] as string[], minor: [] as string[], page: [] as string[], size: [] as string[], redrawn: [] as string[] };
  // Write mode: a pane with an open RESTAGE entry is redrawn whole by the
  // artist (autoRedrawRestage), which replaces the image; an area fix on it
  // would be thrown away, so its area findings wait for the redraw's change
  // review instead.
  const restagePanes = new Set<string>();
  // The latest finding per ledger id.
  const latest = new Map<string, Finding>();
  const open = new Map<string, string>();
  if (!rulingsOnly) {
    for (const f of findingsLite(run.id, review.id)) {
      const e = ledger[f.ledger_id];
      if (e?.status === "open" && !e.pending_resolution) open.set(f.ledger_id, f.id);
    }
    for (const f of findingsById(run.id, review.id, [...open.values()])) latest.set(f.ledger_id, f);
  }
  const ruled = new Map<string, string>();
  for (const id of unroutedRulings(run)) {
    const text = getLedgerEntry(run.id, id)?.ruling?.text;
    const f = latest.get(id) ?? latestFinding(run, id);
    if (!text || !f) continue;
    ruled.set(id, text);
    latest.set(id, f);
  }
  const byPane = new Map<string, FixAsk[]>();
  for (const f of latest.values()) {
    const e = ledger[f.ledger_id];
    // An entry with a pending resolution waits for its originator's answer:
    // no fix is painted for it meanwhile.
    if (!e || e.status !== "open" || e.pending_resolution || f.computed) continue;
    if (!severities.includes(e.severity)) {
      left.minor.push(f.ledger_id);
      continue;
    }
    if (isRestage(f.message) || isRestage(e.message)) {
      left.restage.push(f.ledger_id);
      const rl = reviewPanes[f.pane]?.label ?? current[f.pane]?.label;
      if (rl && run.mode === "write") restagePanes.add(rl);
      continue;
    }
    if (!f.box) {
      left.nobox.push(f.ledger_id);
      continue;
    }
    const label = reviewPanes[f.pane]?.label ?? current[f.pane]?.label;
    if (!label) continue;
    const ask: FixAsk = {
      ledger_id: f.ledger_id,
      role: f.role,
      severity: e.severity,
      message: f.message,
      // An issue thread's decided art text replaces the reviewer's fix (threads.ts).
      fix: ruled.get(f.ledger_id) ?? decidedArtFix(run.id, f.ledger_id) ?? f.fix,
      box: f.box,
    };
    byPane.set(label, [...(byPane.get(label) ?? []), ask]);
  }
  const tickets: FixTicket[] = [];
  for (const [label, asks] of byPane) {
    if (restagePanes.has(label)) {
      left.redrawn.push(label);
      continue;
    }
    const pane = current.find((p) => p.label === label);
    if (!pane || !pane.image || !pane.image_path) {
      left.page.push(label);
      continue;
    }
    const meta = getImageMeta(pane.image);
    if (!meta || !(meta.width > 0) || !(meta.height > 0)) {
      left.size.push(label);
      continue;
    }
    tickets.push({
      id: `FX-${review.id.slice(-6)}-${pane.index}`,
      pane: pane.index,
      label,
      sb_rev: run.sb_rev,
      orig_sha: pane.image,
      orig_path: pane.image_path,
      width: meta.width,
      height: meta.height,
      asks,
      rects: asks.map((a) => paddedRect(a.box, meta.width, meta.height)),
      status: "queued",
      proposal: null,
      conflicts: [],
      decided: null,
    });
  }
  tickets.sort((a, b) => a.pane - b.pane);
  if (left.restage.length) notes.push(`RESTAGE (full redraw via sbr_redraw): ${left.restage.join(", ")}`);
  if (left.redrawn.length) notes.push(`panes being redrawn for RESTAGE (area fixes wait for the redraw's change review): ${left.redrawn.join(", ")}`);
  if (left.nobox.length) notes.push(`no box, so no area fix: ${left.nobox.join(", ")}`);
  if (left.minor.length) notes.push(`severity not in fix_severities (no fix image): ${left.minor.join(", ")}`);
  if (left.page.length) notes.push(`panes cut from a page image (no pane file to composite): ${left.page.join(", ")}`);
  if (left.size.length) notes.push(`panes of unknown pixel size: ${left.size.join(", ")}`);
  return { tickets, notes };
}

/// Entries the arbiter (or the owner) kept open that went to no fix yet.
export function unroutedRulings(run: Run): string[] {
  if (!isAutonomous(run)) return [];
  return workable(run, ledgerLite(run.id))
    .filter((e) => e.ruling && !e.ruling.routed && e.status === "open" && !e.pending_resolution)
    .map((e) => e.id);
}

export function markRouted(run: Run, ids: string[]): void {
  batchDigests(() => {
    for (const id of ids) {
      const e = getLedgerEntry(run.id, id);
      if (!e?.ruling) continue;
      e.ruling.routed = true;
      saveLedgerEntry(run.id, e);
    }
  });
}

/// What an open finding asks for was worded wrong (1.24.6): from now on the
/// painter, the arbiter and every next try get `text`. It is changed where they
/// read it: on the newest finding, on a ruling that goes before it, and on the
/// asks of tickets that are not decided yet. Returns those tickets.
export function correctFix(run: Run, ledgerId: string, text: string, by: string): string[] {
  const e = getLedgerEntry(run.id, ledgerId);
  if (!e) throw new Error(`ledger_id '${ledgerId}' is not in run ${run.id}'s ledger`);
  // A settled one too: the text waits for the entry to be opened again.
  const fix = clip(text, LIMITS.fix);
  for (const r of [...listReviews(run)].reverse()) {
    const items = findingsLite(run.id, r.id).filter((f) => f.ledger_id === e.id);
    if (!items.length) continue;
    const f = findingsById(run.id, r.id, [items[items.length - 1].id])[0];
    if (f) putFindings(run.id, r.id, [{ ...f, fix }]);
    break;
  }
  if (e.ruling) {
    e.ruling = { ...e.ruling, text: fix };
    saveLedgerEntry(run.id, e);
  }
  const touched: string[] = [];
  for (const round of listRounds(run.id)) {
    const before = touched.length;
    for (const t of round.tickets) {
      if (t.status !== "queued" && t.status !== "briefed" && t.status !== "proposed") continue;
      const asks = [...t.asks, ...(t.rest ?? [])].filter((a) => a.ledger_id === e.id);
      for (const a of asks) a.fix = fix;
      if (asks.length) touched.push(t.id);
    }
    if (touched.length > before) putRound(round);
  }
  appendActivity(run.id, clip(`${e.id}: what has to change was corrected by ${by}: ${fix}`, LIMITS.activityLine), "info");
  return touched;
}

// ── Commands and briefs ─────────────────────────────────────────────────────

export function fixesDir(runId: string): string {
  return `${workDir(runId)}/fixes`;
}

export function fixPath(runId: string, ticketId: string): string {
  return `${fixesDir(runId)}/${ticketId}.jpg`;
}

/// Feather width in pixels: the mask ramps from 0 to 1 INSIDE each padded rect,
/// but not where the rect ends at the edge of the image (1.24.7): there is no
/// seam to hide, and a bolt 14 px from the top could never be painted over.
export function featherPx(width: number, height: number): number {
  return Math.max(2, Math.round(Math.min(width, height) * 0.02));
}

/// The composite commands, one per converter, the run's own converter first
/// (`run.converter` when the probe found one, else magick → convert → ffmpeg).
/// Each is ONE plain command (no shell) and feathers the edges with a blurred
/// mask kept inside the padded rects.
export function compositeCommands(run: Run, t: FixTicket, edit: string, out: string): string[] {
  const W = t.width;
  const H = t.height;
  if (t.whole) {
    const im = (bin: string) => `${bin} ${edit} -resize ${W}x${H}! -quality 90 ${out}`;
    const whole: Record<string, string> = { magick: im("magick"), convert: im("convert"), ffmpeg: `ffmpeg -y -loglevel error -i ${edit} -vf scale=${W}:${H} -frames:v 1 -q:v 2 ${out}` };
    return (run.converter ? [run.converter] : ["magick", "convert", "ffmpeg"]).map((c) => whole[c]);
  }
  const F = featherPx(W, H);
  const lo = (v: number) => (v <= 0 ? 0 : v + F);
  const hi = (v: number, end: number) => (v >= end ? end : v - F);
  const draws = t.rects
    .map(([x0, y0, x1, y1]) => {
      const a = Math.min(lo(x0), x1 - 1);
      const b = Math.min(lo(y0), y1 - 1);
      const c = Math.max(a, hi(x1, W) - 1);
      const d = Math.max(b, hi(y1, H) - 1);
      return `-draw "rectangle ${a},${b} ${c},${d}"`;
    })
    .join(" ");
  const sigma = Math.max(1, Math.round((F / 3) * 10) / 10);
  const im = (bin: string) =>
    `${bin} ${t.orig_path} ( ${edit} -resize ${W}x${H}! ) ( -size ${W}x${H} xc:black -fill white ${draws} ` +
    `-blur 0x${sigma} ) -composite -quality 90 ${out}`;
  // The same soft mask: hard-edged crops showed as squares on every plain wall.
  const boxes = t.rects.map(([x0, y0, x1, y1]) => {
    const a = Math.min(lo(x0), x1 - 1);
    const b = Math.min(lo(y0), y1 - 1);
    return `drawbox=x=${a}:y=${b}:w=${Math.max(1, hi(x1, W) - a)}:h=${Math.max(1, hi(y1, H) - b)}:color=white:t=fill`;
  });
  const ff =
    `ffmpeg -y -loglevel error -i ${t.orig_path} -i ${edit} -f lavfi -i color=black:s=${W}x${H} -filter_complex ` +
    `"${ORIGINAL};[1:v]scale=${W}:${H}:flags=lanczos,${editToYuv(edit)}[e];[2:v]format=gbrp,${boxes.join(",")},gblur=sigma=${sigma},` +
    `${MASK_AND_MERGE}" ${SAVE} ${out}`;
  const all: Record<string, string> = { magick: im("magick"), convert: im("convert"), ffmpeg: ff };
  const order = run.converter ? [run.converter] : ["magick", "convert", "ffmpeg"];
  return order.map((c) => all[c]);
}

export function fixDeskPrompt(run: Run): string {
  const auto = isAutonomous(run);
  return [
    `You are the FIX DESK of Peckboard storyboarding run ${run.id} (${run.title}).`,
    "Reviewers reported problems on panes with a box and a proposed fix. You paint area-only fixes:",
    "the plugin sends you ONE ticket (one pane, the merged asks of every reviewer) per turn.",
    "",
    "Per ticket:",
    "1. LOOK at the pane: sbr_pane_image({ pane }). That answer IS the original drawing.",
    "2. Generate ONE edited image of the WHOLE pane with your native image tool: same framing, style,",
    "   line weight and composition, changing ONLY what the asks name, inside their boxes. Then END",
    "   YOUR TURN without a tool call: Peckboard copies the image into .peckboard/generated-images/",
    "   when the turn ends.",
    "3. Next turn: composite ONLY the ticket's boxes onto the ORIGINAL with the ONE run_command the",
    "   ticket gives (fill in the generated file name; plain command, no shell). Pixels outside the",
    "   boxes must stay the original's.",
    `4. Hand it in: sbr_fix_proposed({ ticket_id, path }). ${auto ? "The arbiter" : "The owner"} accepts or rejects it.`,
    ...(run.extension
      ? [
          "A ticket marked WHOLE PANE is a redraw: one new image of the whole pane with every ask right, converted with the",
          "command the ticket gives, no boxes. It names its references and the shot row; do not keep what the asks call wrong.",
          "One that says PAINT OVER THE SET PLAN starts from a block picture with the characters posed in it (sbr_pose), never from the old drawing.",
          "A ticket marked BODY PART paints only a hand, an arm or a head again, over a mannequin you pose with sbr_pose.",
        ]
      : []),
    "If two asks contradict each other and you cannot satisfy both, call",
    auto
      ? "sbr_fix_conflict({ ticket_id, ledger_ids, note }) naming BOTH sides: the arbiter chooses."
      : "sbr_fix_conflict({ ticket_id, ledger_ids, note }) for the ones only the owner can decide.",
    "Do not change other panes, the shot plan, the ledger or the environment. One ticket per turn.",
    ...coverLines(fixModelOf(run)),
    "  For a ticket that means: when the tool refused it twice, hand THAT in with",
    "  sbr_fix_proposed({ ticket_id, refused: \"<what the tool said>\" }), not a room note. Its findings stay open and the next ticket comes.",
    `You never resolve a finding: an accepted fix is the ${auto ? "ARBITER's" : "OWNER's"} decision, and anything else only`,
    "proposes a resolution its originating reviewer must agree to. The run room (sbr_room_read /",
    "sbr_room_post) is where findings are discussed; post a note or evidence there when you are mentioned.",
    ...(auto ? [AUTONOMOUS_LINE] : []),
  ].join("\n");
}

/// Findings a block picture answers by itself: where things are, and the camera.
const LAYOUT_ROLES: readonly string[] = ["geospatial", "framing", "shot_grammar", "environment", "inventory", "scale"];
/// Other findings told in full on a block ticket.
const BLOCK_ASKS = 6;

/// A pane may hold dozens of findings that say one thing in many words, some
/// against the set plan: an image made from all of them follows none. With the
/// arbiter's points those are what counts; the ids are listed for the record.
function blockAsks(t: FixTicket): string[] {
  const line = (a: FixAsk) => `- ${a.ledger_id} · ${a.role} · ${a.severity}: ${a.message}${a.fix ? ` FIX: ${a.fix}` : ""}`;
  if (!t.points) {
    return ["WHOLE PANE: a new image in which ALL of these are right. Several may be the same problem in other words; where two contradict, follow the set plan and the shot row:", ...t.asks.map(line)];
  }
  const rest = t.asks.filter((a) => !LAYOUT_ROLES.includes(a.role));
  const told = rest.slice(0, BLOCK_ASKS);
  const others = t.asks.filter((a) => !told.includes(a)).map((a) => a.ledger_id);
  return [
    t.target
      ? `WHOLE PANE: ${t.start ? "the edited image" : "a new image, painted"} from the TARGET PICTURE the reviewers agreed on (version ${t.target}; sbr_target({ pane: ${t.pane} }) shows it). What it has to get right, and nothing else about the layout counts:`
      : "WHOLE PANE: a new image. What it has to get right, decided on all the findings, the shot row and the set plan (nothing else about the layout counts):",
    t.points,
    ...(told.length ? ["Besides the layout:", ...told.map(line)] : []),
    ...(others.length ? [`Settled by the points above: ${others.join(", ")}. Do not look them up.`] : []),
  ];
}

/// The camera of a pane and who stands where, as one key.
function viewKey(run: Run, pane: number, envRev = Number(run.env_rev) || 0): string {
  const env = envRev > 0 ? getEnv(run.id, envRev) : null;
  return `v_${shortHash(JSON.stringify([env?.cameras[String(pane)] ?? null, env?.positions[String(pane)] ?? null]))}`;
}

/// Earlier reasons a brief carries, and how long each may be.
const PAST_REASONS = 4;
const PAST_REASON = 260;
/// Edits of one nearly right image before a try starts from nothing again.
const START_TRIES = 2;

/// What the rejected images of a pane teach the next one, over all rounds, as
/// long as the pane's drawing is still the one they were made for: why each was
/// rejected, the last pose, and a nearly right image to go on from. The same
/// pane is otherwise painted from nothing every time, with another thing wrong.
export function learned(run: Run, rounds: FixRound[], label: string, pane: number, sha: string, limb: boolean): Pick<FixTicket, "again" | "before" | "start" | "hint" | "pose" | "absent"> {
  const tries = rounds
    .flatMap((r) => r.tickets)
    .filter((t) => t.label === label && t.orig_sha === sha && t.status === "rejected" && !!t.proposal && !!t.decided && (t.kind === "limb") === limb)
    .reverse()
    .sort((a, b) => (a.decided!.at === b.decided!.at ? 0 : a.decided!.at < b.decided!.at ? 1 : -1));
  if (!tries.length) return {};
  const said = [...new Set(tries.map((t) => t.decided!.note.trim()).filter(Boolean))];
  const near = limb ? undefined : tries.find((t) => t.whole && t.decided!.near === viewKey(run, pane));
  const go = !!near && tries.filter((t) => t.start?.ticket === near.id).length < START_TRIES;
  const posed = tries.find((t) => t.pose)?.pose;
  return {
    ...(said.length ? { again: clip(said[0], LIMITS.note) } : {}),
    ...(said.length > 1 ? { before: said.slice(1, 1 + PAST_REASONS).map((s) => clip(s, PAST_REASON)) } : {}),
    ...(go ? { start: { ticket: near!.id, path: near!.proposal!.path, sha: near!.proposal!.sha, why: near!.decided!.note }, ...(near!.pose ? { pose: near!.pose, ...(near!.absent ? { absent: near!.absent } : {}) } : {}) } : posed ? { hint: posed } : {}),
  };
}

/// Asks an edit cannot carry: another pose or another camera is a new picture.
/// Unless whoever says what has to change begins it with "EDIT:" (1.25.6): an arm
/// too long in S9-01 is no reason to paint its hall and its doors again.
const NEW_PICTURE = ["anatomy", "framing"];
const asEdit = (a: FixAsk): boolean => /^\s*EDIT:/i.test(a.fix);

/// Every ask says EDIT: then the pane is an edit, with a set plan picture or
/// without one (1.25.14): S3-12 was asked for as "one new image of the whole pane"
/// because only its objects were wrong.
export const editsOnly = (asks: FixAsk[]): boolean => asks.length > 0 && asks.every(asEdit);

/// Two edits of this very drawing were rejected already.
const failedEdits = (tickets: FixTicket[], sha: string): boolean => tickets.filter((t) => t.orig_sha === sha && t.start?.current && t.status === "rejected").length >= START_TRIES;

/// A pane whose drawing was already painted over the set plan and ACCEPTED is
/// EDITED, not painted again from its blocks (1.22.0). To make a ring and a chair
/// a little larger S9-01 was painted anew: its handrail came back doubled, its
/// lamps and its door handle were others, and the better drawing was gone. Not
/// when the plan of the pane changed since, and not after two failed edits.
export function editOfCurrent(run: Run, rounds: FixRound[], label: string, pane: number, image: { sha: string; path: string }, asks: FixAsk[]): Pick<FixTicket, "start" | "pose" | "absent"> {
  if (!asks.length || asks.some((a) => !asEdit(a) && (NEW_PICTURE.includes(a.role) || isRestage(a.message)))) return {};
  const tickets = rounds.flatMap((r) => r.tickets.filter((t) => t.label === label).map((t) => ({ t, review: r.review_id })));
  // A patch put into it since (a bolt, a collar) leaves it the drawing it was
  // (1.25.5): S9-05 was about to be painted anew, Alex and all, for one rail post.
  const madeBy = (sha: string) => tickets.find(({ t }) => t.status === "accepted" && t.proposal?.sha === sha);
  let base = madeBy(image.sha);
  for (let n = 0; base && !(base.t.whole && base.t.mock && base.t.pose) && n < 20; n++) base = madeBy(base.t.orig_sha);
  const why = clip(asks.map((a) => `${a.message}${a.fix ? ` FIX: ${a.fix}` : ""}`).join(" | "), LIMITS.note);
  // Every ask says EDIT: then the drawing is good otherwise, however old it is and
  // whatever it was made from (1.25.10): S1-03 was to be painted anew for one hand.
  if (asks.every(asEdit) && !failedEdits(tickets.map(({ t }) => t), image.sha)) return { start: { ticket: base?.t.id ?? "", path: image.path, sha: image.sha, why, current: true } };
  if (!base || !(base.t.whole && base.t.mock && base.t.pose)) return {};
  const now = viewKey(run, pane);
  // Before 1.22.0 the view was not kept: the review after it froze the same plan.
  const reviews = listReviews(run);
  const after = reviews[reviews.findIndex((r) => r.id === base.review) + 1];
  if ((base.t.decided?.near ?? viewKey(run, pane, Number(after?.env_rev) || Number(run.env_rev) || 0)) !== now) return {};
  if (failedEdits(tickets.map(({ t }) => t), image.sha)) return {};
  return { start: { ticket: base.t.id, path: image.path, sha: image.sha, why, current: true }, pose: base.t.pose, ...(base.t.absent ? { absent: base.t.absent } : {}) };
}

/// Why the images before were rejected.
export function pastLines(t: FixTicket): string[] {
  return [
    ...(t.restore ? [`BRING BACK what the pane lost when it was last repainted: ${t.restore}`] : []),
    ...(t.again ? [`The last image was REJECTED: ${t.again}`] : []),
    ...(t.before?.length ? ["Images before that one were rejected for this; none of it may come back:", ...t.before.map((s) => `- ${s}`)] : []),
  ];
}

/// A ticket that goes on from a nearly right image.
function startBrief(run: Run, t: FixTicket, cmd: string, others: string[], out: string): string {
  const s = t.start!;
  const past = [t.again, ...(t.before ?? [])].filter((x): x is string => !!x && x !== s.why);
  return [
    `Fix ticket ${t.id} · pane ${t.pane} (${t.label}) · ${t.width}×${t.height} px · start from ${s.path}`,
    s.current
      ? "THE PANE'S OWN DRAWING IS GOOD. EDIT THAT IMAGE; do not start over. Its objects, their design and number, and its light stay as they are."
      : "NEARLY RIGHT ALREADY: the image made before has the right layout. EDIT THAT IMAGE; do not start over.",
    `Change ONLY what was wrong with it: ${s.why}`,
    ...(t.restore ? [`BRING BACK too what the pane lost when it was last repainted: ${t.restore}`] : []),
    ...(past.length ? ["Other images of this pane were rejected for this; none of it may come back:", ...past.map((x) => `- ${x}`)] : []),
    "",
    "What the finished image has to show (most of it is there already: keep it):",
    ...blockAsks(t),
    ...paneFacts(run, t.label),
    "",
    `1. LOOK at ${s.path} with your image viewer${t.mock ? `, at sbr_set_mock({ pane: ${t.pane} }) for where everything belongs,` : ""} and at the character and object sheets named above.`,
    `2. Generate ONE image with ${s.path} as the picture to edit (open it last) and the sheets as references only:`,
    "   \"Change only this: <what was wrong, in one or two sentences>. Everything else stays exactly as it is: every object, edge, size and",
    "   place, the camera, the characters' pose, faces and costume where they are right, the light and the style.\" Then end your turn.",
    "3. Next turn: put ONLY WHAT CHANGED into the pane. An image tool redraws all of it a little, and after three edits a clean face has smudges and scratches.",
    `   sbr_fix_proposed({ ticket_id: "${t.id}", generated: "<the file your image tool reported>", area: [[x0, y0, x1, y1], …] }): one box in pixels of the pane`,
    "   (the image scaled to its size) round each thing that had to change, with 20 to 40 px to spare, its edges along a line of the drawing (a door, a jamb, a dark",
    "   outline) where there is one, and never across a face. A face is inside a box only when the face is what had to change. The answer is the command: run it.",
    "   An ask that says to put something back from a FILE needs no image tool: generated is that file, area the box it names.",
    `   LOOK at the result next to ${s.path}: is what was wrong right now, nothing else moved, and no border or other tint to be seen round a box? If there is, take`,
    "   another box, along a line of the drawing. Only when none hides it, take your image whole, and LOOK at every face enlarged before you do:",
    `   \`${cmd}\``,
    ...(others.length ? [`   If that converter is missing, in order: ${others.map((c) => `\`${c}\``).join(" , then ")}`] : []),
    `   The result must stay ${t.width}×${t.height} px and at most 1 MiB. Hand it in: sbr_fix_proposed({ ticket_id: "${t.id}", path: "${out}" }).`,
  ].join("\n");
}

function mockLines(t: FixTicket): string[] {
  if (!t.mock) return [];
  return [
    `EXPECTED SET: LOOK at sbr_set_mock({ pane: ${t.pane} }) before you draw. Every wall, door and object ${t.whole ? "goes" : "inside the boxes goes"} where that picture has it: same side,`,
    "same order from left to right, same size in the frame, same thing in front. Do not keep a layout of the old drawing that differs from it.",
    "Its characters are standing stand-ins: take the pose from the shot row, the place and the facing from the mock.",
  ];
}

/// An image of this pane was rejected because one sees where it was put in: the
/// tone of a generated image differs a little from the drawing, and a plain wall
/// shows it. The next one is taken whole, so there is no edge to see. So is every
/// SECOND try in a round (1.24.7): what the arbiter asked for after the first may
/// lie outside the box of the finding (lockers of one width down to the floor).
export function showsPatch(t: Pick<FixTicket, "kind" | "whole" | "again" | "before"> & { id?: string }): boolean {
  if (t.kind === "limb" || t.whole) return false;
  if (t.again && /-r\d+$/.test(t.id ?? "")) return true;
  return [t.again, ...(t.before ?? [])].some((s) => !!s && /\b(patch(es)?|seams?|splices?|rectang\w*|(hard|sharp|straight) (\w+ )?(edges?|cuts?|lines?)|tonal|tone (change|shift|break|step)s?|bands?)\b/i.test(s));
}

function patchFreeBrief(run: Run, t: FixTicket, out: string): string {
  const [cmd, ...others] = compositeCommands(run, { ...t, whole: true }, "<generated>", out);
  return [
    `Fix ticket ${t.id} · pane ${t.pane} (${t.label}) · ${t.width}×${t.height} px · original ${t.orig_path}`,
    "NO PATCH: an image made for this before was put in as a patch, and that did not do. This time your image is taken WHOLE, not only its boxes.",
    "Fix ONLY these asks:",
    ...t.asks.map((a) => `- ${a.ledger_id} · ${a.role} · ${a.severity} · around [${a.box.map((v) => Math.round(v * 1000) / 1000).join(", ")}]: ${a.message}${a.fix ? ` FIX: ${a.fix}` : ""}`),
    ...pastLines(t),
    ...exampleLines(run, t.asks, !!t.mock),
    ...mockLines(t),
    ...objectLines(run, t.pane),
    "",
    `1. sbr_pane_image({ pane: ${t.pane} }) and LOOK at it: everything the asks do not name has to be the same in your image.`,
    `2. Generate ONE image with ${t.orig_path} as the picture to edit (open it last):`,
    "   \"Change only this: <the asks, in one or two sentences>. Everything else stays exactly as it is: every object, edge, size and place,",
    "   the camera, the face and the pose, the light, the tones of walls and floor, and the style. No patch, no visible border.\" Then end your turn.",
    `3. Next turn: if ${fixesDir(run.id)}/ does not exist yet, run_command \`mkdir -p ${fixesDir(run.id)}\` once. Convert it with run_command, <generated> = the file name your image tool reported:`,
    `   \`${cmd}\``,
    ...(others.length ? [`   If that converter is missing, in order: ${others.map((c) => `\`${c}\``).join(" , then ")}`] : []),
    `   LOOK at it next to the original: did anything else change or move? The result must stay ${t.width}×${t.height} px and at most 1 MiB.`,
    `4. sbr_fix_proposed({ ticket_id: "${t.id}", path: "${out}" }).`,
    `Contradictory asks: sbr_fix_conflict({ ticket_id: "${t.id}", ledger_ids: [...], note }).`,
  ].join("\n");
}

export function ticketBrief(run: Run, t: FixTicket): string {
  // A ticket built before 1.25.10 that should have been an edit becomes one now.
  if (t.whole && !t.start && !t.proposal && editsOnly(t.asks)) {
    const at = getPanes(run.id, run.sb_rev).find((p) => p.label === t.label);
    if (at?.image === t.orig_sha && at.image_path) Object.assign(t, editOfCurrent(run, listRounds(run.id), t.label, t.pane, { sha: at.image, path: at.image_path }, t.asks));
  }
  const out = fixPath(run.id, t.id);
  if (t.kind === "limb") return limbBrief(run, t);
  if (showsPatch(t)) return patchFreeBrief(run, t, out);
  if (t.whole) {
    const [cmd, ...others] = compositeCommands(run, t, "<generated>", out);
    if (t.start) return startBrief(run, t, cmd, others, out);
    if (isBlockTicket(t)) {
      return [
        `Fix ticket ${t.id} · pane ${t.pane} (${t.label}) · ${t.width}×${t.height} px · original ${t.orig_path}`,
        ...blockAsks(t),
        ...paneFacts(run, t.label),
        ...pastLines(t),
        ...exampleLines(run, t.asks, true),
        "",
        ...blockSteps(run, t, [cmd, ...others]),
      ].join("\n");
    }
    return [
      `Fix ticket ${t.id} · pane ${t.pane} (${t.label}) · ${t.width}×${t.height} px · original ${t.orig_path}`,
      "WHOLE PANE: redraw this pane so that ALL of these are right. Several may be the same problem in other words;",
      "where two contradict, follow the shot row below. Keep the characters on model and the set as the panes around it show it:",
      ...t.asks.map((a) => `- ${a.ledger_id} · ${a.role} · ${a.severity}: ${a.message}${a.fix ? ` FIX: ${a.fix}` : ""}`),
      ...paneFacts(run, t.label),
      ...pastLines(t),
      ...exampleLines(run, t.asks, !!t.mock),
      ...mockLines(t),
      "",
      `1. LOOK at sbr_pane_image({ pane: ${t.pane} }) and the panes next to it (${[t.pane - 1, t.pane + 1].filter((p) => p >= 0 && p < run.pane_count).join(" and ")}), and at the references named above.`,
      "2. Generate ONE new image of the whole pane, same style and aspect, then end your turn.",
      `3. Next turn: if ${fixesDir(run.id)}/ does not exist yet, run_command \`mkdir -p ${fixesDir(run.id)}\` once.`,
      "   Then convert it with run_command, <generated> = the file name your image tool reported (only if",
      "   unknown, the newest file in .peckboard/generated-images/ created after this brief — LOOK at it):",
      `   \`${cmd}\``,
      ...(others.length ? [`   If that converter is missing, in order: ${others.map((c) => `\`${c}\``).join(" , then ")}`] : []),
      `   The result must stay ${t.width}×${t.height} px and at most 1 MiB.`,
      `4. sbr_fix_proposed({ ticket_id: "${t.id}", path: "${out}" }).`,
    ].join("\n");
  }
  const [first, ...rest] = compositeCommands(run, t, "<generated>", out);
  const asks = t.asks.map((a, i) => {
    const [x0, y0, x1, y1] = t.rects[i];
    return (
      `- ${a.ledger_id} · ${a.role} · ${a.severity} · box [${a.box.map((v) => Math.round(v * 1000) / 1000).join(", ")}]` +
      ` (padded pixels ${x0},${y0}–${x1},${y1}): ${a.message}${a.fix ? ` FIX: ${a.fix}` : ""}`
    );
  });
  return [
    `Fix ticket ${t.id} · pane ${t.pane} (${t.label}) · ${t.width}×${t.height} px · original ${t.orig_path}`,
    "Fix ONLY these asks (one image for all of them):",
    ...asks,
    ...pastLines(t),
    ...exampleLines(run, t.asks, !!t.mock),
    ...mockLines(t),
    ...objectLines(run, t.pane),
    "",
    `1. sbr_pane_image({ pane: ${t.pane} }) and look at it.`,
    "2. Generate ONE edited image of the whole pane fixing only these asks, then end your turn.",
    `3. Next turn: if ${fixesDir(run.id)}/ does not exist yet, run_command \`mkdir -p ${fixesDir(run.id)}\` once.`,
    "   Then composite with run_command, <generated> = the file name your image tool reported (only if",
    "   unknown, the newest file in .peckboard/generated-images/ created after this brief — LOOK at it):",
    `   \`${first}\``,
    ...(rest.length ? [`   If that converter is missing, in order: ${rest.map((c) => `\`${c}\``).join(" , then ")}`] : []),
    `   The result must stay ${t.width}×${t.height} px and at most 1 MiB.`,
    `4. sbr_fix_proposed({ ticket_id: "${t.id}", path: "${out}" }).`,
    "The mask cuts off something an ask needs (it lies outside the box)? That is NO conflict: when nothing but the asks changed in your image, take it whole",
    `   instead: \`${compositeCommands(run, { ...t, whole: true }, "<generated>", out)[0]}\`, LOOK at it next to the original, and hand it in.`,
    `Contradictory asks: sbr_fix_conflict({ ticket_id: "${t.id}", ledger_ids: [...], note }).`,
  ].join("\n");
}

export function fixDeskNudge(run: Run, t: FixTicket): string {
  const out = fixPath(run.id, t.id);
  if (t.kind === "limb") {
    return (
      `Storyboarding run ${run.id}: your turn ended and body-part ticket ${t.id} (pane ${t.pane}, ${t.label}) is still owed. ` +
      (t.pose
        ? `If you generated its image, call sbr_fix_proposed({ ticket_id: "${t.id}", generated: "<the generated file's path>" }) for the command that puts it back, run it, look, and hand in ${out}. ` +
          "If not, look at the plate, generate ONE image from it and end your turn."
        : `Pose it with sbr_pose({ ticket_id: "${t.id}", … }), build the plate, generate ONE image from it and end your turn.`)
    );
  }
  // An edit first (1.25.13): an edit ticket without a pose was told to pose its people
  // and paint over the blocks, which is the repaint its brief forbids.
  if (t.start) {
    return `Storyboarding run ${run.id}: your turn ended and fix ticket ${t.id} (pane ${t.pane}, ${t.label}) is still owed. If you already generated its image, put only what changed into the pane as the ticket says (sbr_fix_proposed with generated and area gives the command), look at it, and hand it in: sbr_fix_proposed({ ticket_id: "${t.id}", path: "${out}" }); otherwise edit ${t.start.path} as the ticket says, ONE image, and end your turn.`;
  }
  if (isBlockTicket(t) && !t.pose && !editsOnly(t.asks)) {
    return `Storyboarding run ${run.id}: your turn ended and fix ticket ${t.id} (pane ${t.pane}, ${t.label}) is still owed. Pose its characters in the set with sbr_pose({ ticket_id: "${t.id}", … }), make the base, paint ONE image over it and end your turn.`;
  }
  return (
    `Storyboarding run ${run.id}: your turn ended and fix ticket ${t.id} (pane ${t.pane}, ${t.label}) is still ` +
    "owed. If you already generated its edited image, composite it with the command from the ticket and " +
    `call sbr_fix_proposed({ ticket_id: "${t.id}", path: "${out}" }); otherwise look at the pane ` +
    `(sbr_pane_image({ pane: ${t.pane} })), generate it now and end your turn.`
  );
}

// ── Starting a round ────────────────────────────────────────────────────────

/// The model the fix desk runs on, or null when there is none.
export function fixModelOf(run: Run): string | null {
  const own = str(run.settings?.fix_model);
  if (own) return own;
  return runMode(run) === "write" ? (run.artist_model ?? null) : null;
}

function tell(run: Run, text: string): void {
  if (!run.session_id) return;
  try {
    orchestrateSend(run.session_id, text);
  } catch (_e) {
    // the activity log is the record
  }
}

function nextQueued(round: FixRound): FixTicket | null {
  return round.tickets.find((t) => t.status === "queued" || t.status === "briefed") ?? null;
}

/// Add tickets for the arbiter's rulings to a round that is done painting.
export function supplementRound(run: Run, review: Review, round: FixRound): boolean {
  const built = extended(run) ? buildPaneTickets(run, review) : buildTickets(run, review, true);
  const have = new Set(round.tickets.map((t) => t.id));
  const more = built.tickets.map((t) => {
    let id = t.id;
    for (let k = 2; have.has(id); k++) id = `${t.id}-${k}`;
    have.add(id);
    return { ...t, id };
  });
  const model = round.model ?? (extended(run) ? fixModelOf(run) : null);
  if (!more.length || !model || (!round.session_id && !extended(run))) return false;
  round.model = model;
  // Never painted, and their asks are on the new tickets.
  if (extended(run)) {
    for (const t of round.tickets) if (t.status === "queued" || t.status === "briefed") Object.assign(t, { status: "rejected", decided: { by: "the plugin", at: nowIso(), note: "no image was made; a later ticket replaces it" } });
  }
  round.tickets.push(...more);
  // A fresh session for them, like a restart.
  round.status = "stalled";
  putRound(round);
  return startFixDesk(run, review, false).round?.status === "working";
}

/// AUTONOMOUS RUNS: every open entry nobody works on yet goes to a fix, once
/// the triage, the originators, the threads and the arbiter are done
/// (autopilot.ts asks only then). True when something is being fixed now.
export function routeOpen(run: Run): boolean {
  const review = [...listReviews(run)].reverse().find((r) => r.status === "done");
  if (!review) return false;
  const rulings = unroutedRulings(run);
  const round = getRound(run.id, review.id);
  let started = false;
  if (!round) {
    if (findingRows(run.id, review.id).length || rulings.length) started = startFixDesk(run, review, false).round?.status === "working";
  } else if (rulings.length && round.status === "done") {
    started = supplementRound(run, review, round);
  }
  // Write mode: RESTAGE entries, and ruled ones no area fix can carry.
  const painted = new Set((getRound(run.id, review.id)?.tickets ?? []).filter((t) => t.status === "queued" || t.status === "briefed").flatMap((t) => t.asks.map((a) => a.ledger_id)));
  const redrawn = !round || rulings.length ? autoRedrawRestage(requireRun(run.id), review, rulings.filter((id) => !painted.has(id))) : null;
  if (rulings.length) markRouted(run, rulings);
  if (redrawn) appendActivity(run.id, clip(`Redraw of ${redrawn.join(", ")} sent to the artist`, LIMITS.activityLine), "info");
  return started || !!redrawn;
}

/// Open the fix desk for a finished review. `explicit` (the orchestrator's
/// sbr_fix_desk_start) refuses what the automatic start skips quietly; a
/// stalled round is restarted with a fresh session.
export function startFixDesk(run: Run, review: Review, explicit: boolean): { round: FixRound | null; note: string } {
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    if (explicit) throw new Error(`run ${run.id} is ${run.status}; no fix desk`);
    return { round: null, note: `run is ${run.status}` };
  }
  if (!isLive(run)) {
    if (explicit) throw new Error(`run ${run.id} waits for the owner (${run.owner_reason ?? run.status}); the fix desk starts when it goes on`);
    return { round: null, note: "run is paused" };
  }
  if (run.closing) {
    if (explicit) throw new Error(`run ${run.id} is closing (${run.closing.reason}); no more fixes are made`);
    return { round: null, note: "run is closing" };
  }
  if (review.status !== "done") {
    if (explicit) throw new Error(`${review.label} is ${review.status}; the fix desk works on a finished review`);
    return { round: null, note: "review not done" };
  }
  const existing = getRound(run.id, review.id);
  if (existing && existing.status !== "stalled") {
    if (explicit) {
      throw new Error(
        `${review.label} already has a fix desk round (${existing.status}` +
          `${existing.tickets.length ? `, ${existing.tickets.length} tickets` : ""}); accept or reject its tickets`,
      );
    }
    return { round: existing, note: "already" };
  }
  const model = fixModelOf(run);
  let round: FixRound;
  if (existing) {
    round = existing;
  } else {
    const built = extended(run) ? buildPaneTickets(run, review) : buildTickets(run, review);
    round = {
      run_id: run.id,
      review_id: review.id,
      review_label: review.label,
      status: "working",
      model,
      session_id: null,
      current: null,
      tickets: built.tickets,
      notes: built.notes,
      change_id: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    };
  }
  if (!model) {
    round.status = "skipped";
    round.notes = [...round.notes, "review mode has no settings.fix_model, so no fix images"];
    putRound(round);
    appendActivity(
      run.id,
      `Fix desk skipped for ${review.label}: review mode needs settings.fix_model (a codex: or grok: model)`,
      "info",
    );
    return { round, note: "skipped: no fix_model" };
  }
  if (!round.tickets.some((t) => t.status === "queued" || t.status === "briefed")) {
    round.status = "done";
    putRound(round);
    appendActivity(
      run.id,
      `Fix desk: no area fixes for ${review.label}` + (round.notes.length ? ` (${round.notes.join("; ")})` : ""),
      "info",
    );
    return { round, note: "no tickets" };
  }
  let sid: string;
  try {
    sid = orchestrateCreateSession({
      folder_id: run.folder_id,
      name: clip(`Storyboard fix desk: ${run.title} · ${review.label}`, 200),
      model,
      system_prompt: fixDeskPrompt(run),
    });
  } catch (e) {
    if (explicit) throw new Error(`could not create the fix desk session (${model}): ${errMsg(e)}`);
    appendActivity(run.id, `Fix desk could not start (${model}): ${errMsg(e)}`, "failed");
    return { round: null, note: "session failed" };
  }
  putSessionIndex(sid, { run_id: run.id, review_id: review.id, role: "fix_desk" });
  const first = nextQueued(round)!;
  first.status = "briefed";
  const before = round.session_id;
  round.current = first.id;
  round.session_id = sid;
  round.status = "working";
  putRound(round);
  if (before && isAutonomous(run)) {
    try {
      orchestrateTerminate(before);
    } catch (_e) {
      // already stopped
    }
  }
  appendActivity(
    run.id,
    `Fix desk started for ${review.label} (${model}): ${round.tickets.length} ticket${round.tickets.length === 1 ? "" : "s"}` +
      (round.notes.length ? `; left out — ${round.notes.join("; ")}` : ""),
    "info",
  );
  try {
    orchestrateSend(sid, ticketBrief(run, first));
  } catch (e) {
    round.status = "stalled";
    putRound(round);
    if (explicit) throw new Error(`the fix desk session was created but could not be briefed: ${errMsg(e)}`);
  }
  return { round, note: "started" };
}

/// The ledger entries the findings reviewer still has to set before the fix
/// desk may start by itself: every entry this review found that is still
/// `open` and `sbr_ledger_update` has not set since the review finished. An
/// entry it settled (fixed, waived, resolved by evidence, needs-decision) is
/// done whoever set it.
export function untriaged(run: Run, review: Review): string[] {
  const ledger = ledgerLiteMap(run.id);
  const touched = new Set(review.triaged ?? []);
  // An entry with a proposal is being settled already (its originator, then
  // the arbiter): an autonomous run triages only what nobody works on.
  const auto = isAutonomous(run);
  const ids = new Set(findingsLite(run.id, review.id).map((f) => f.ledger_id));
  return [...ids].filter((id) => ledger[id]?.status === "open" && !ledger[id]?.ruling && !(auto && ledger[id]?.pending_resolution) && !touched.has(id));
}

/// `sbr_ledger_update` has set `ledgerId`: record it on the newest finished
/// review that found it and has no fix desk round yet (the one being triaged).
export function noteTriaged(run: Run, ledgerId: string): void {
  const review = [...listReviews(run)]
    .reverse()
    .find(
      (r) =>
        r.status === "done" &&
        !getRound(run.id, r.id) &&
        findingsLite(run.id, r.id).some((f) => f.ledger_id === ledgerId),
    );
  if (!review) return;
  const triaged = review.triaged ?? [];
  if (triaged.includes(ledgerId)) return;
  review.triaged = [...triaged, ledgerId];
  putReview(review);
}

/// The automatic routing, after the findings reviewer's turn: the newest
/// finished review with findings, when nothing else is batching or running
/// and the findings reviewer has set every entry it still had open
/// (`untriaged`). Every entry left open is acted on without an orchestrator
/// step: art fixes go to the fix desk, and in write mode the RESTAGE entries
/// go to the artist as one redraw (`autoRedrawRestage`). The orchestrator
/// orchestrates; it does not pick which findings are worked.
export function maybeAutoFixDesk(run: Run): void {
  // An autonomous run routes everything at once, when nothing is still being
  // decided (autopilot.ts).
  if (isAutonomous(run)) return;
  try {
    if (!isLive(run) && run.status !== "needs-owner") return;
    const reviews = listReviews(run);
    if (reviews.some((r) => r.status === "batching" || r.status === "running")) return;
    const done = [...reviews].reverse().find((r) => r.status === "done");
    if (!done || getRound(run.id, done.id)) return;
    if (!findingRows(run.id, done.id).length) return;
    const left = untriaged(run, done);
    if (left.length && run.triage_waiting === done.id) return;
    if (left.length) {
      run.triage_waiting = done.id;
      putRun(run);
      appendActivity(
        run.id,
        `Fix desk waits for triage of ${done.label}: ${left.length} open entr${left.length === 1 ? "y" : "ies"} ` +
          `not set yet (${left.slice(0, 8).join(", ")}${left.length > 8 ? ", …" : ""})`,
        "info",
      );
      return;
    }
    const out = startFixDesk(run, done, false);
    const redrawn = autoRedrawRestage(requireRun(run.id), done);
    const parts: string[] = [];
    if (out.round?.status === "working") {
      parts.push(
        `the fix desk is painting area-only fixes for ${done.label} ` +
          `(${out.round.tickets.length} ticket${out.round.tickets.length === 1 ? "" : "s"}); the owner accepts or ` +
          "rejects each proposal on the page",
      );
    }
    if (redrawn) parts.push(`the plugin sent the RESTAGE entries ${redrawn.join(", ")} to the artist as a redraw`);
    if (parts.length) {
      tell(
        run,
        `Storyboarding run ${run.id}: ${parts.join("; ")}. You orchestrate; you never decide: do not judge, ` +
          "excuse or re-route these findings. End your turn and wait for the plugin.",
      );
    }
  } catch (e) {
    appendActivity(run.id, `Fix desk could not start: ${errMsg(e)}`, "failed");
  }
}

/// The round is finished when no ticket is queued or briefed.
function advance(run: Run, round: FixRound): FixTicket | null {
  const next = nextQueued(round);
  round.current = next ? next.id : null;
  if (!next && round.status === "working") {
    round.status = "done";
    const waiting = round.tickets.filter((t) => t.status === "proposed").length;
    appendActivity(run.id, `Fix desk done for ${round.review_label}: ${waiting} proposal${waiting === 1 ? "" : "s"} to decide`, "info");
    if (isAutonomous(run)) return next;
    tell(
      run,
      `Storyboarding run ${run.id}: the fix desk finished ${round.review_label}: ${waiting} proposed fix` +
        `${waiting === 1 ? "" : "es"} wait for the owner's decision on the page. End your turn and wait.`,
    );
  }
  return next;
}

// ── Fix-desk session tools ──────────────────────────────────────────────────

function deskContext(context: any, args: Record<string, any>, action: string): { run: Run; sid: string; round: FixRound; ticket: FixTicket } {
  const { run, sid } = runOfSession(context, ["fix_desk"], action);
  const entry = getSessionIndex(sid);
  const round = entry?.review_id ? getRound(run.id, entry.review_id) : null;
  if (!round || round.session_id !== sid) throw new Error("this session is no longer the fix desk of a round; end your turn");
  const ticketId = reqString(args, "ticket_id", 80);
  const ticket = round.tickets.find((t) => t.id === ticketId);
  if (!ticket) {
    throw new Error(`ticket ${ticketId} is not one of this round's: ${round.tickets.map((t) => t.id).join(", ")}`);
  }
  return { run, sid, round, ticket };
}

/// Read and check a proposed image: under fixes/, a JPEG or PNG of at most
/// 1 MiB, the original's exact pixel size and not the original itself.
export function checkProposal(run: Run, t: FixTicket, rawPath: unknown): FixProposal {
  const path = str(rawPath);
  if (!path) throw new Error("path is required");
  const dir = fixesDir(run.id);
  if (!path.startsWith(`${dir}/`) || path.includes("..")) {
    throw new Error(`path must be under ${dir}/ (e.g. ${fixPath(run.id, t.id)})`);
  }
  const ext = (path.split(".").pop() ?? "").toLowerCase();
  if (!["jpg", "jpeg", "png"].includes(ext)) throw new Error(`path must be a .jpg or .png image ('${path}')`);
  let bytes;
  try {
    bytes = readFileBase64(path);
  } catch (e) {
    throw new Error(`'${path}' could not be read: ${errMsg(e)}`);
  }
  if (!bytes.base64) throw new Error(`'${path}' is empty`);
  if (bytes.truncated || bytes.size > LIMITS.imageBytes) {
    throw new Error(`'${path}' is ${bytes.size} bytes, over the ${LIMITS.imageBytes}-byte limit; use -quality 85`);
  }
  const size = imageSize(bytes.base64);
  if (size.width !== t.width || size.height !== t.height) {
    throw new Error(
      `the proposal is ${size.width}×${size.height} px but pane ${t.label} is ${t.width}×${t.height}: composite onto ` +
        "the ORIGINAL with the ticket's command (the edited image is resized to the pane), do not resize the result",
    );
  }
  const sha = contentId(bytes.base64);
  if (sha === t.orig_sha) throw new Error("this file is the original pane, unchanged; composite the edited image onto it");
  if (t.start && sha === t.start.sha) throw new Error(`this file is ${t.start.path}, the image that was rejected, unchanged; change what was wrong with it: ${t.start.why}`);
  if (!getImageMeta(sha)) {
    putImage(sha, { mime: ext === "png" ? "image/png" : "image/jpeg", width: size.width, height: size.height }, bytes.base64);
  }
  return { path, sha, width: size.width, height: size.height, verified_outside: false, at: nowIso() };
}

/// The boxes an edit changed (1.25.15). An edit taken whole wears the rest down:
/// Alex's clean cheek in S9-17 was a brown smudge after four of them.
function areaOf(v: unknown, t: FixTicket): FixTicket["rects"] {
  const how = `area is required on an edit ticket: 1 to 8 boxes [x0, y0, x1, y1] in pixels of the pane (${t.width}×${t.height}) round what had to change`;
  if (!Array.isArray(v) || !v.length || v.length > 8) throw new Error(how);
  return v.map((b) => {
    if (!Array.isArray(b) || b.length !== 4 || !b.every((n) => Number.isInteger(n))) throw new Error(how);
    const [x0, y0, x1, y1] = b as number[];
    if (x0 < 0 || y0 < 0 || x1 > t.width || y1 > t.height || x1 - x0 < 8 || y1 - y0 < 8) throw new Error(`${how}; [${b.join(", ")}] is none`);
    return [x0, y0, x1, y1];
  });
}
export function toolFixProposed(args: any, context: any): unknown {
  const a = argsOf(args, ["ticket_id", "path", "generated", "area", "refused"]);
  const { run, sid, round, ticket } = deskContext(context, a, "propose a fix");
  // The image tool refused the picture: the ticket leaves the queue and the next
  // one comes. One refused pane must not cost the round its other panes.
  const refused = optString(a, "refused", 400);
  if (refused) {
    if (ticket.status !== "queued" && ticket.status !== "briefed") throw new Error(`ticket ${ticket.id} is ${ticket.status}; nothing more to hand in for it`);
    ticket.status = "rejected";
    ticket.decided = { by: "the image tool", at: nowIso(), note: clip(`REFUSED by the image tool, no image was made: ${refused}`, LIMITS.note) };
    clearSessionIdle(sid);
    const next = advance(run, round);
    putRound(round);
    appendActivity(run.id, clip(`The image tool refused ${ticket.label} (${ticket.id}): ${refused}. Its findings stay open; the fix desk goes on`, LIMITS.activityLine), "failed");
    return {
      ticket_id: ticket.id,
      status: "refused",
      next_ticket: next?.id ?? null,
      next: next ? `Recorded; its findings stay open. End this turn now; ticket ${next.id}'s brief comes as the next message.` : "Recorded; its findings stay open. Every ticket of this round is handled. End your turn.",
    };
  }
  if (ticket.kind === "limb" && !ticket.pose) throw new Error(`ticket ${ticket.id} has no pose yet: sbr_pose first, then paint from its plate`);
  if (isBlockTicket(ticket) && !ticket.pose && !ticket.start && !ticket.asks.every(asEdit)) throw new Error(`ticket ${ticket.id} is painted over its block picture: sbr_pose first (figures: [] when nobody is in the shot), then paint over the base it answers`);
  const made = optString(a, "generated", 300);
  if (made) {
    const edits = ticket.kind !== "limb" && (!!ticket.start || (!!ticket.whole && editsOnly(ticket.asks)));
    if (ticket.kind !== "limb" && !edits) throw new Error("generated is for a body-part or an edit ticket; this one has its command in the brief");
    const area = edits ? areaOf(a.area, ticket) : null;
    if (!/^[A-Za-z0-9._/-]+\.(png|jpe?g|webp)$/i.test(made) || made.includes("..") || made.startsWith("/") || made.startsWith("-")) throw new Error("generated must be the folder-relative path of the image your tool made, e.g. .peckboard/generated-images/exec-….png");
    clearSessionIdle(sid);
    const out = fixPath(run.id, ticket.id);
    const [cmd, ...others] = area ? compositeCommands(run, { ...ticket, whole: undefined, orig_path: ticket.start?.path ?? ticket.orig_path, rects: area }, made, out) : limbCommands(run, ticket, made, out);
    return {
      ticket_id: ticket.id,
      command: cmd,
      ...(others.length ? { if_that_converter_is_missing: others } : {}),
      next: `Run it with run_command, LOOK at ${out}, then hand it in: sbr_fix_proposed({ ticket_id: "${ticket.id}", path: "${out}" }).`,
    };
  }
  if (ticket.status === "accepted" || ticket.status === "rejected" || ticket.status === "conflict") {
    throw new Error(`ticket ${ticket.id} is ${ticket.status}; nothing more to hand in for it`);
  }
  ticket.proposal = checkProposal(run, ticket, a.path);
  round.gave_up = 0;
  ticket.status = "proposed";
  ticket.guide_env = Number(run.env_rev) || 0;
  clearSessionIdle(sid);
  const next = advance(run, round);
  putRound(round);
  appendActivity(run.id, `Fix desk proposed a fix for ${ticket.label} (${ticket.id})`, "info");
  return {
    ticket_id: ticket.id,
    status: ticket.status,
    sha: ticket.proposal.sha,
    verified_outside: ticket.proposal.verified_outside,
    next_ticket: next?.id ?? null,
    next: next
      ? `End this turn now; ticket ${next.id}'s brief comes as the next message.`
      : "Every ticket of this round is handled. End your turn.",
  };
}

export function toolFixConflict(args: any, context: any): unknown {
  const a = argsOf(args, ["ticket_id", "ledger_ids", "note"]);
  const { run, sid, round, ticket } = deskContext(context, a, "report a fix conflict");
  if (ticket.status !== "queued" && ticket.status !== "briefed") {
    throw new Error(`ticket ${ticket.id} is ${ticket.status}; a conflict is reported before a proposal`);
  }
  if (!Array.isArray(a.ledger_ids) || !a.ledger_ids.length) {
    throw new Error(`ledger_ids is required: the asks of this ticket only ${decider(run)} can decide`);
  }
  const ids: string[] = [];
  for (const [i, v] of (a.ledger_ids as unknown[]).entries()) {
    const id = str(v);
    if (!ticket.asks.some((k) => k.ledger_id === id)) {
      throw new Error(`ledger_ids[${i}] '${id}' is not an ask of ticket ${ticket.id}: ${ticket.asks.map((k) => k.ledger_id).join(", ")}`);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  const note = reqString(a, "note", LIMITS.note);
  for (const id of ids) {
    requestLedgerStatus(requireRun(run.id), id, "needs-decision", { kind: "plugin", role: "fix_desk", via: "the fix desk" }, note);
  }
  ticket.conflicts.push({ ledger_ids: ids, note, at: nowIso() });
  const keep = ticket.asks.map((k, i) => ({ k, r: ticket.rects[i] })).filter((x) => !ids.includes(x.k.ledger_id));
  ticket.asks = keep.map((x) => x.k);
  ticket.rects = keep.map((x) => x.r);
  if (!ticket.asks.length) ticket.status = "conflict";
  clearSessionIdle(sid);
  const next = ticket.status === "conflict" ? advance(requireRun(run.id), round) : ticket;
  putRound(round);
  return {
    ticket_id: ticket.id,
    needs_decision: ids,
    asks_left: ticket.asks.map((k) => k.ledger_id),
    status: ticket.status,
    next:
      ticket.status === "conflict"
        ? next
          ? `Nothing left to paint on this ticket. End this turn; ticket ${next.id} comes next.`
          : "Nothing left to paint. End your turn."
        : `Paint the remaining asks (${ticket.asks.map((k) => k.ledger_id).join(", ")}) and hand them in with sbr_fix_proposed.`,
  };
}

/// Who decided a ticket first, for the one who comes second.
function decidedBy(t: FixTicket): string {
  return t.decided ? ` (decided already by ${t.decided.by.startsWith("the arbiter") ? "the arbiter" : t.decided.by.startsWith("the reviewers") ? "the reviewers" : "the owner"}${t.decided.note ? `: ${t.decided.note}` : ""})` : "";
}

// ── Accept / reject ─────────────────────────────────────────────────────────

/// Accept a proposed fix: a new storyboard revision with the fixed pane, and
/// one change for every fix accepted while its change review still batches.
/// `arb`: the arbiter accepts it (arbiter.ts), not the owner; with `signers`
/// the reviewers who were asked do, each for its own findings (signoff.ts).
export function acceptTicket(runId: string, ticketId: string, by: string, arb?: { sid: string; reason: string; keep?: string[]; signers?: Record<string, { sid: string; saw: string }> }): Record<string, unknown> {
  const run = requireRun(runId);
  tick(run);
  const fresh = requireRun(run.id);
  const { round, ticket } = findTicket(fresh.id, ticketId);
  if (ticket.status !== "proposed" || !ticket.proposal) {
    throw new Error(`ticket ${ticket.id} is ${ticket.status}${decidedBy(ticket)}; only a proposed fix can be accepted`);
  }
  if (fresh.status === "closed" || fresh.status === "cancelled" || fresh.status === "failed") {
    throw new Error(`run ${fresh.id} is ${fresh.status}; the fix cannot be recorded`);
  }
  const current = getPanes(fresh.id, fresh.sb_rev);
  const pane = current.find((p) => p.label === ticket.label);
  if (!pane) throw new Error(`pane ${ticket.label} is not in storyboard r${fresh.sb_rev}`);
  if (pane.image !== ticket.orig_sha) {
    throw new Error(
      `pane ${ticket.label} has changed since the fix was proposed (storyboard r${fresh.sb_rev}); reject this ticket`,
    );
  }
  const changeLimit = (fresh.change_ids ?? []).length;
  const batching = round.change_id ? getChange(fresh.id, round.change_id) : null;
  const batchReview = batching?.review_id ? getReview(fresh.id, batching.review_id) : null;
  const joining = !!(batching && batchReview && batchReview.status === "batching");
  if (!joining && changeLimit >= LIMITS.changes) {
    throw new Error(`run ${fresh.id} already holds ${changeLimit} changes, the limit for one run`);
  }

  const seed = new Map<string, string>();
  for (const p of current) {
    if (p.image_path && p.image) seed.set(p.image_path, p.image);
    if (p.page_image_path && p.page_image) seed.set(p.page_image_path, p.page_image);
  }
  seed.set(ticket.proposal.path, ticket.proposal.sha);
  const entries = current.map((p) => ({
    label: p.label,
    page: p.page,
    ...(p.box ? { box: p.box } : {}),
    ...(p.label === ticket.label
      ? { image: ticket.proposal!.path }
      : p.image_path
        ? { image: p.image_path }
        : {}),
    ...(p.page_image_path ? { page_image: p.page_image_path } : {}),
  }));
  const reg = registerPanes(fresh, entries, `Fix accepted: ${ticket.label} (${ticket.id})`, seed);
  const after = requireRun(fresh.id);

  // Write mode: the drawing record follows the pane, so the shot plan shows it.
  if (runMode(after) === "write") {
    const doc = getDrawing(after.id);
    if (doc) {
      doc.drawn[ticket.label] = { path: ticket.proposal.path, sha: ticket.proposal.sha, at: nowIso() };
      doc.updated_at = nowIso();
      putDrawing(doc);
    }
  }

  // What the arbiter says the image does not fix stays open for the next round.
  const keep = arb?.keep ?? [];
  const ids = ticket.asks.map((k) => k.ledger_id).filter((id) => !keep.includes(id));
  let changeId: string;
  let reviewId: string;
  if (joining && batching && batchReview) {
    batching.panes = [...new Set([...batching.panes, pane.index])].sort((x, y) => x - y);
    batching.summary = clip(`${batching.summary}; ${ticket.label} (${ids.join(", ")})`, LIMITS.summary);
    batching.sb_rev = after.sb_rev;
    putChange(batching);
    batchReview.scope = unionScope(
      batchReview.scope,
      computeScope({ paneCount: after.pane_count, panes: [pane.index], items: [], setStates: [] }, envScope(after)),
    );
    putReview(batchReview);
    changeId = batching.id;
    reviewId = batchReview.id;
    appendActivity(after.id, `Fix ${ticket.id} accepted by ${by}; joined change ${batching.id}`, "info");
  } else {
    const out = submitChange(
      after,
      {
        summary: clip(`Fix desk: ${ticket.label} (${ids.join(", ")})`, LIMITS.summary),
        panes: [pane.index],
        env_touched: false,
        items: [],
        set_states: [],
      },
      by,
    );
    changeId = out.change.id;
    reviewId = out.review.id;
    round.change_id = out.change.id;
    appendActivity(after.id, `Fix ${ticket.id} accepted by ${by}`, "info");
  }
  ticket.status = "accepted";
  ticket.decided = { by, at: nowIso(), note: arb?.reason ?? "", ...(ticket.whole ? { near: viewKey(after, ticket.pane) } : {}) };
  putRound(round);
  const later = [...(ticket.rest ?? []), ...ticket.asks.filter((k) => keep.includes(k.ledger_id) && ticket.kind !== "limb" && isLimbAsk(k))];
  // Accepting a fix is the OWNER's decision (the page's route) or, in an
  // autonomous run, the ARBITER's: the asks it paints are fixed on that
  // authority, recorded on each finding's channel.
  for (const id of ids) {
    try {
      if (arb) {
        const e = getLedgerEntry(fresh.id, id);
        const role = arb.signers ? (arb.signers[e?.role ?? ""] ? e!.role : Object.keys(arb.signers)[0]) : null;
        const mine = role ? arb.signers![role] : null;
        if (e && !isLedgerSettled(e.status)) arbiterApply(requireRun(fresh.id), id, "fixed", mine?.sid ?? arb.sid, `fix image ${ticket.id} on ${ticket.label} accepted: ${mine?.saw ?? arb.reason}`, null, false, role);
        continue;
      }
      requestLedgerStatus(requireRun(fresh.id), id, "fixed", { kind: "owner", by }, `the owner accepted fix ${ticket.id} on ${ticket.label}`);
    } catch (_e) {
      // a waived entry stays waived
    }
  }
  // Hands and limbs the new image still has wrong: that part alone, next.
  const next = followUp(requireRun(fresh.id), round.review_id, ticket.id, later, null);
  return { ticket_id: ticket.id, status: ticket.status, sb_rev: reg.sb_rev, change_id: changeId, review_id: reviewId, joined: joining, ...(keep.length ? { still_open: keep } : {}), ...(next ? { next_ticket: next } : {}) };
}

/// Images one pane may get in a round of an extended run; one more when the last
/// was rejected as nearly right (1.25.4): S9-10 would have kept a drawing with
/// impossible grips because a door leaf was missing behind a handle.
export const PANE_IMAGES = 2;

/// One more ticket on a pane of an extended run, on the pane as it is now:
/// what an accepted image left wrong on a body, or a rejected one again with
/// what was wrong with it. The desk's own session goes on with it.
function followUp(run: Run, reviewId: string, ticketId: string, asks: FixAsk[], again: string | null): string | null {
  if (!extended(run) || !isLive(run)) return null;
  const round = getRound(run.id, reviewId);
  const t = round?.tickets.find((x) => x.id === ticketId);
  if (!round || !t || !round.model) return null;
  const ledger = ledgerLiteMap(run.id);
  const open = asks.filter((k) => ledger[k.ledger_id]?.status === "open" && !ledger[k.ledger_id]?.pending_resolution);
  if (!open.length || round.tickets.filter((x) => x.label === t.label && x.proposal && x.ext === t.ext).length >= PANE_IMAGES + (again && t.status === "rejected" && t.decided?.near ? 1 : 0)) return null;
  const pane = getPanes(run.id, run.sb_rev).find((p) => p.label === t.label);
  const meta = pane?.image && pane.image_path ? getImageMeta(pane.image) : null;
  if (!pane?.image || !pane.image_path || !meta || !(meta.width > 0) || !(meta.height > 0)) return null;
  const limb = open.every(isLimbAsk) && (!again || t.kind === "limb" || !!t.rest?.length);
  const past = learned(run, listRounds(run.id), t.label, pane.index, pane.image, limb);
  const edit = !limb && t.whole && (t.mock || editsOnly(open)) && !past.start ? editOfCurrent(run, listRounds(run.id), t.label, pane.index, { sha: pane.image, path: pane.image_path }, open) : {};
  let id = "";
  for (let k = 2; !id || round.tickets.some((x) => x.id === id); k++) id = `${t.id.replace(/-r\d+$/, "")}-r${k}`;
  round.tickets.push({
    id,
    pane: pane.index,
    label: t.label,
    sb_rev: run.sb_rev,
    orig_sha: pane.image,
    orig_path: pane.image_path,
    width: meta.width,
    height: meta.height,
    asks: open,
    rects: open.map((a) => (t.whole && !limb ? [0, 0, meta.width, meta.height] : paddedRect(a.box, meta.width, meta.height))),
    ...(limb ? { kind: "limb" as const } : { ...(t.whole ? { whole: true } : {}), ...(t.mock ? { mock: true } : {}) }),
    ...(again && t.pose && !limb ? { pose: t.pose, ...(t.absent ? { absent: t.absent } : {}) } : {}),
    ...past,
    ...edit,
    ...(again ? { again: clip(again, LIMITS.note) } : {}),
    ...(t.ext ? { ext: t.ext } : {}),
    ...(t.points && !limb ? { points: t.points } : {}),
    // The next try is made from the same agreed target and set reference.
    ...(t.target && !limb ? { target: t.target } : {}),
    ...(t.anchor && !limb ? { anchor: t.anchor } : {}),
    status: "queued",
    proposal: null,
    conflicts: [],
    decided: null,
  });
  appendActivity(run.id, again ? `Fix desk: ${t.label} is painted once more (${id})` : `Fix desk: the body part still wrong on ${t.label} is painted next (${id})`, "info");
  if (round.status === "working") {
    putRound(round);
    return id;
  }
  const first = nextQueued(round)!;
  first.status = "briefed";
  round.current = first.id;
  round.status = "working";
  putRound(round);
  const sid = round.session_id;
  const entry = sid ? getSessionIndex(sid) : null;
  if (sid && entry) {
    putSessionIndex(sid, { ...entry, idle_ends: 0, seq_at_last_end: Number(entry.progress_seq) || 0 });
    try {
      orchestrateSend(sid, ticketBrief(run, first));
      return id;
    } catch (_e) {
      // gone: a fresh one below
    }
  }
  round.status = "stalled";
  putRound(round);
  const review = getReview(run.id, reviewId);
  if (review) startFixDesk(run, review, false);
  return id;
}

/// `near`: the arbiter says its layout is right; the next try edits it.
export function rejectTicket(runId: string, ticketId: string, by: string, note: string, near = false): Record<string, unknown> {
  const run = requireRun(runId);
  const { round, ticket } = findTicket(run.id, ticketId);
  if (ticket.status !== "proposed") {
    throw new Error(`ticket ${ticket.id} is ${ticket.status}${decidedBy(ticket)}; only a proposed fix can be rejected`);
  }
  ticket.status = "rejected";
  ticket.decided = { by, at: nowIso(), note: clip(note, LIMITS.note), ...(near && ticket.whole ? { near: viewKey(run, ticket.pane) } : {}) };
  putRound(round);
  appendActivity(run.id, `Fix ${ticket.id} (${ticket.label}) rejected by ${by}${note ? `: ${note}` : ""}; its findings stay open`, "info");
  // The body part that waited for this image is painted on the pane as it is;
  // without one the same asks get one more try, told what was wrong.
  const next = followUp(requireRun(run.id), round.review_id, ticket.id, ticket.rest?.length ? ticket.rest : ticket.asks, ticket.rest?.length ? null : note || "no reason was given");
  return { ticket_id: ticket.id, status: ticket.status, open: ticket.asks.map((k) => k.ledger_id), ...(next ? { next_ticket: next } : {}) };
}

// ── Orchestrator tools ──────────────────────────────────────────────────────

function orchestratorRun(context: any, args: Record<string, any>, action: string): Run {
  const { run } = runOfSession(context, ["orchestrator"], action);
  const named = str(args.run_id);
  if (named && named !== run.id) throw new Error(`this session belongs to run ${run.id} and cannot ${action} on run ${named}`);
  return run;
}

export function toolFixDeskStart(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "review_id"]);
  const run = orchestratorRun(context, a, "start the fix desk");
  const reviews = listReviews(run);
  const wanted = str(a.review_id);
  const review = wanted
    ? reviews.find((r) => r.id === wanted)
    : [...reviews].reverse().find((r) => r.status === "done");
  if (!review) throw new Error(wanted ? `review ${wanted} is not a review of run ${run.id}` : "no review is done yet");
  const out = startFixDesk(run, review, true);
  const after = requireRun(run.id);
  after.progress_seq = (Number(after.progress_seq) || 0) + 1;
  after.idle_ends = 0;
  putRun(after);
  const r = out.round;
  return {
    review_id: review.id,
    status: r?.status ?? null,
    tickets: (r?.tickets ?? []).map((t) => ({ id: t.id, pane: t.pane, label: t.label, asks: t.asks.map((k) => k.ledger_id) })),
    notes: r?.notes ?? [],
    next:
      r?.status === "working"
        ? `The fix desk paints one ticket per turn. End your turn; ${isAutonomous(run) ? "the arbiter accepts or rejects each proposal" : "the owner accepts or rejects each proposal on the page"}.`
        : isAutonomous(run)
          ? "Nothing to paint. End your turn; the plugin goes on by itself."
        : r?.status === "skipped"
          ? "Skipped: review mode needs settings.fix_model. The owner fixes the open findings; record each fix they " +
            "hand you with sbr_submit_change, citing the ledger_ids it addresses."
          : "No area fixes to paint. The owner fixes what is open; record each fix they hand you with " +
            "sbr_submit_change, citing the ledger_ids it addresses.",
  };
}

/// Refused for every session: accepting a fix is the owner's alone, on the
/// page (`fixAcceptRoute`). The orchestrator orchestrates, it does not decide.
export function toolFixAccept(args: any, context: any): unknown {
  argsOf(args, ["run_id", "ticket_id"]);
  const { entry } = callerOf(context);
  const who = entry?.role === "orchestrator" ? "the orchestrator" : `a ${entry?.role ?? "non-run"} session`;
  throw new Error(
    `${who} cannot accept a fix: the orchestrator orchestrates, it does not decide, and no session accepts ` +
      "or rejects a proposed fix. " +
      (entry && isAutonomous(requireRun(entry.run_id))
        ? "Only the run's arbiter does. End your turn."
        : "Only the owner does, on the Storyboards page. End your turn and wait."),
  );
}

/// The page's view of the fix desk: every round with its tickets.
export function fixDeskView(run: Run): { rounds: FixRound[]; model: string | null } {
  return { rounds: listRounds(run.id), model: fixModelOf(run) };
}

// ── Watchdog ────────────────────────────────────────────────────────────────

/// `session.agent.ended` for the fix desk: like the artist's. A turn that
/// moved on gets the next ticket's brief (never sent from inside a tool
/// call); a silent one is nudged; FIX_IDLE_ENDS silent turns in a row stop
/// the round (`stalled`; sbr_fix_desk_start restarts it).
/// `replace` (an autonomous run): a stopped desk is started again in a fresh
/// session while it answers true; then its tickets stay unpainted.
export function fixDeskEnded(run: Run, sid: string, reviewId: string | null, how: string, replace?: () => boolean): Record<string, unknown> {
  const out = deskEnded(run, sid, reviewId, how, !!replace);
  while (replace && out.stalled && reviewId && isLive(requireRun(run.id)) && replace()) {
    const review = getReview(run.id, reviewId);
    if (review && startFixDesk(requireRun(run.id), review, false).round?.status === "working") return { ok: true, replaced: true };
  }
  return out;
}

function deskEnded(run: Run, sid: string, reviewId: string | null, how: string, auto: boolean): Record<string, unknown> {
  const round = reviewId ? getRound(run.id, reviewId) : null;
  if (!round || round.session_id !== sid || round.status !== "working") return { ok: true };
  const entry = getSessionIndex(sid);
  if (!entry) return { ok: true };
  const seq = Number(entry.progress_seq) || 0;
  const progressed = seq !== (Number(entry.seq_at_last_end) || 0);
  const current = round.tickets.find((t) => t.id === round.current) ?? null;
  if (!current) {
    putSessionIndex(sid, { ...entry, idle_ends: 0, seq_at_last_end: seq });
    return { ok: true, idle: true };
  }
  if (progressed) {
    putSessionIndex(sid, { ...entry, idle_ends: 0, seq_at_last_end: seq });
    if (current.status === "queued") {
      current.status = "briefed";
      putRound(round);
      return send(run, round, sid, ticketBrief(run, current), { ok: true, briefed: current.id });
    }
    return send(run, round, sid, fixDeskNudge(run, current), { ok: true, continued: current.id });
  }
  // A paused run's fix desk is not silent: it is told to go on with the run.
  if (!isLive(run)) return send(run, round, sid, fixDeskNudge(run, current), { ok: true, paused: true });
  const idle = (Number(entry.idle_ends) || 0) + 1;
  putSessionIndex(sid, { ...entry, idle_ends: idle, seq_at_last_end: seq });
  if (idle >= FIX_IDLE_ENDS) current.stalls = (Number(current.stalls) || 0) + 1;
  if (idle >= FIX_IDLE_ENDS && auto && current.stalls! >= 2 && (Number(round.gave_up) || 0) < GIVE_UP_ROW - 1) {
    // A second session handed nothing in for this ticket either: IT is given
    // up, not the round (1.19.3). The live run lost 32 panes of a round to one
    // pane its image tool refused.
    round.gave_up = (Number(round.gave_up) || 0) + 1;
    current.status = "rejected";
    current.decided = { by: "the plugin", at: nowIso(), note: "No image was handed in for this ticket; it was skipped so that the round goes on." };
    const next = advance(run, round);
    putSessionIndex(sid, { ...entry, idle_ends: 0, seq_at_last_end: seq });
    appendActivity(run.id, `The fix desk handed nothing in for ${current.id} (${how}); skipped, the round goes on`, "failed");
    if (!next) {
      putRound(round);
      return { ok: true, skipped: current.id };
    }
    next.status = "briefed";
    putRound(round);
    return send(run, round, sid, ticketBrief(run, next), { ok: true, skipped: current.id, briefed: next.id });
  }
  if (idle >= FIX_IDLE_ENDS) {
    round.status = "stalled";
    putRound(round);
    appendActivity(run.id, `Fix desk stopped on ${current.id} (${how})${auto ? "" : "; sbr_fix_desk_start restarts it"}`, "failed");
    if (!auto) tell(
      run,
      `Storyboarding run ${run.id}: the fix desk stopped without handing in ${current.id} (it may be waiting for a ` +
        "command approval). Restart it with sbr_fix_desk_start({ run_id }), or relay to the owner that the fix desk stopped.",
    );
    return { ok: true, stalled: true };
  }
  appendActivity(
    run.id,
    idle === 1 ? `The fix desk's image turn for ${current.id} ended; asked it to hand the fix in` : `Watchdog: the fix desk ended a turn without progress; nudged it`,
    "info",
  );
  return send(run, round, sid, fixDeskNudge(run, current), { ok: true, nudged: true });
}

function send(run: Run, round: FixRound, sid: string, text: string, ok: Record<string, unknown>): Record<string, unknown> {
  try {
    orchestrateSend(sid, text);
  } catch (e) {
    round.status = "stalled";
    putRound(round);
    appendActivity(run.id, `The fix desk could not be resumed: ${errMsg(e)}`, "failed");
    return { ok: true, stalled: true };
  }
  return ok;
}

// ── Registry and schemas ────────────────────────────────────────────────────

export const FIXDESK_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_fix_desk_start: toolFixDeskStart,
  sbr_fix_proposed: toolFixProposed,
  sbr_fix_conflict: toolFixConflict,
  sbr_fix_accept: toolFixAccept,
};

export const FIXDESK_TOOL_SCHEMAS = [
  {
    name: "sbr_fix_desk_start",
    description:
      "Open the fix desk for a finished review (orchestrator): one image-model session that paints area-only " +
      "fix images for the open findings with a box (settings.fix_severities, default all), one ticket per pane (RESTAGE findings are " +
      "left to sbr_redraw). Runs on settings.fix_model, or the artist model in write mode; review mode without " +
      "fix_model is skipped. The plugin also opens it by itself after the findings reviewer's turn. A stalled " +
      "round is restarted.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional inside its orchestrator session)." },
        review_id: { type: "string", description: "The finished review (default: the newest one that is done)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "sbr_fix_proposed",
    description:
      "Fix desk only: hand in the composited fix image of a ticket — the ORIGINAL pane with ONLY the ticket's " +
      "padded boxes replaced by your edited image (the ticket gives the exact command). It must be under " +
      "<work>/fixes/, a JPEG or PNG of at most 1 MiB with the original's exact pixel size. The arbiter (or the owner on the page) accepts or " +
      "rejects it; the next ticket comes when your turn ends.",
    input_schema: {
      type: "object",
      properties: {
        ticket_id: { type: "string", description: "The ticket id from the brief." },
        path: { type: "string", description: "Folder-relative path of the composited image." },
        generated: { type: "string", description: "Body-part and edit tickets, before path: the file your image tool made. The answer is the command that puts it back into the pane." },
        area: {
          type: "array",
          description: "With generated, on an edit ticket: what had to change, as boxes [x0, y0, x1, y1] in pixels of the pane. Everything outside them stays the very pixels of the image that is edited.",
          items: { type: "array", items: { type: "integer", minimum: 0 }, minItems: 4, maxItems: 4 },
          minItems: 1,
          maxItems: 8,
        },
        refused: { type: "string", description: "Instead of path: your image tool refused this picture twice, also with plainer cover in it. What it said, max 400 characters. The ticket leaves the queue, its findings stay open, and the next ticket comes." },
      },
      required: ["ticket_id"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_fix_conflict",
    description:
      "Fix desk only: some asks of a ticket contradict each other: the arbiter (or the owner) decides. The named " +
      "ledger entries become needs-decision and leave the ticket; paint the rest, or, with nothing left, the " +
      "ticket closes as a conflict.",
    input_schema: {
      type: "object",
      properties: {
        ticket_id: { type: "string", description: "The ticket id from the brief." },
        ledger_ids: { type: "array", items: { type: "string" }, description: "The asks (ledger ids) that contradict each other: name both sides." },
        note: { type: "string", description: `Why they conflict (max ${LIMITS.note} characters).` },
      },
      required: ["ticket_id", "ledger_ids", "note"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_fix_accept",
    description:
      "Refused for every session: only the run's arbiter (sbr_arbiter_decide), or the owner on the Storyboards page, accepts or rejects a proposed fix. " +
      "The orchestrator orchestrates, it does not decide — it never accepts or rejects a fix. Kept so a call " +
      "is answered with that reason.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional inside its orchestrator session)." },
        ticket_id: { type: "string", description: "The proposed ticket to accept." },
      },
      required: ["ticket_id"],
      additionalProperties: false,
    },
  },
];

// Routes the page calls (http.ts): POST fix/accept, POST fix/reject.
export function fixAcceptRoute(body: any, by: string): Record<string, unknown> {
  const a = argsOf(body ?? {}, ["id", "ticket_id"]);
  return acceptTicket(reqString(a, "id", 80), reqString(a, "ticket_id", 80), by);
}

export function fixRejectRoute(body: any, by: string): Record<string, unknown> {
  const a = argsOf(body ?? {}, ["id", "ticket_id", "note"]);
  return rejectTicket(reqString(a, "id", 80), reqString(a, "ticket_id", 80), by, optString(a, "note", LIMITS.note));
}
