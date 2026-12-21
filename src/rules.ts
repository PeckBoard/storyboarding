// The flow engine's rules (PLAN.md, Reviews and Changes). Pure: no host
// calls and no store access, so every rule is unit-tested on plain data.
// `flow.ts` reads and writes the documents and calls these.

import {
  type Finding,
  type LedgerEntry,
  type LedgerStatus,
  type ReviewKind,
  type RoleState,
  type Severity,
  isLedgerSettled,
  isRoleDone,
} from "./types";

// ── Scope ───────────────────────────────────────────────────────────────────

/// What the environment model contributes to a scope decision: the per-pane
/// values of its set states, and (when card 3's model records it) the panes an
/// item appears in. Both are optional: with no environment yet, a touched item
/// or set state is taken to persist to the end of the storyboard, which widens
/// the scope rather than narrowing it.
export interface EnvScope {
  setStates?: { id: string; valuesByPane?: Record<string, unknown> | null }[] | null;
  items?: { id: string; panes?: number[] | null }[] | null;
}

export interface ScopeRequest {
  /// Panes of the storyboard revision being reviewed.
  paneCount: number;
  /// Pane indexes the changes touched.
  panes: number[];
  /// Environment item ids the changes touched.
  items?: string[];
  /// Set-state ids the changes touched.
  setStates?: string[];
}

/// Scope of a change review: the touched panes ±1, plus every later pane in
/// which a touched item or set state persists (PLAN.md, Reviews and Changes).
/// Ascending, deduplicated, clipped to the storyboard.
export function computeScope(req: ScopeRequest, env?: EnvScope | null): number[] {
  const n = Math.max(0, Math.floor(req.paneCount) || 0);
  const out = new Set<number>();
  if (n === 0) return [];
  const touched = (Array.isArray(req.panes) ? req.panes : []).filter(
    (p) => Number.isInteger(p) && p >= 0 && p < n,
  );
  for (const p of touched) {
    for (const q of [p - 1, p, p + 1]) if (q >= 0 && q < n) out.add(q);
  }
  // With no touched pane (an environment-only change) every pane counts as
  // later, so the whole storyboard is re-checked for the touched items.
  const last = touched.length ? Math.max(...touched) : -1;

  for (const id of req.items ?? []) {
    const known = (env?.items ?? []).find((i) => i && i.id === id);
    const panes = known && Array.isArray(known.panes) ? known.panes : null;
    if (panes) {
      for (const p of panes) if (Number.isInteger(p) && p > last && p >= 0 && p < n) out.add(p);
    } else {
      for (let p = Math.max(0, last + 1); p < n; p++) out.add(p);
    }
  }

  for (const id of req.setStates ?? []) {
    const state = (env?.setStates ?? []).find((s) => s && s.id === id);
    const values = state && state.valuesByPane && typeof state.valuesByPane === "object" ? state.valuesByPane : null;
    // The touched value persists into each later pane until the set state is
    // given a new value there.
    for (let p = Math.max(0, last + 1); p < n; p++) {
      if (values && Object.prototype.hasOwnProperty.call(values, String(p))) break;
      out.add(p);
    }
  }

  return [...out].sort((a, b) => a - b);
}

/// Union of two scopes (a superseded review's panes join the new batch).
export function unionScope(a: number[], b: number[]): number[] {
  return [...new Set([...(a ?? []), ...(b ?? [])])].sort((x, y) => x - y);
}

export function scopesOverlap(a: number[], b: number[]): boolean {
  const set = new Set(a ?? []);
  return (b ?? []).some((p) => set.has(p));
}

/// Every pane of a storyboard revision (the full and final reviews).
export function allPanes(paneCount: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < Math.max(0, Math.floor(paneCount) || 0); i++) out.push(i);
  return out;
}

// ── Finding identity ────────────────────────────────────────────────────────

/// How a later review recognizes the same problem: the role, the pane and the
/// first twelve significant words of the message. Reviewers reword findings
/// between rounds, so the tail is dropped rather than compared.
export function fingerprint(role: string, pane: number, message: string): string {
  const words = String(message ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .slice(0, 12)
    .join(" ");
  return `${role}|${pane}|${words}`;
}

/// Ledger id for a number: `SB-F001`.
export function ledgerId(n: number): string {
  return `SB-F${String(Math.max(1, Math.floor(n))).padStart(3, "0")}`;
}

// ── fixed / still / new ───────────────────────────────────────────────────

export interface ReconcileInput {
  /// The run's ledger entries.
  entries: LedgerEntry[];
  /// Ledger ids the finished review's findings named.
  found: string[];
  /// Pane indexes the review covered.
  scope: number[];
  /// Roles that finished with a usable result. A role the watchdog failed
  /// proves nothing, so its entries are never called fixed.
  rolesDone: string[];
  /// Role → panes in scope that role finished without a result for (its
  /// session ended its turn after its report). An entry of that role on one
  /// of those panes is not called fixed either.
  unchecked?: Record<string, number[]>;
  /// The review being reconciled: an entry this review itself opened is new,
  /// not still open from an earlier round.
  reviewId: string;
}

/// A finished change or final review against the ledger: which entries it
/// cleared, and which it found again (PLAN.md, Results).
export function reconcile(input: ReconcileInput): { fixed: string[]; still: string[] } {
  const inScope = new Set(input.scope ?? []);
  const done = new Set(input.rolesDone ?? []);
  const found = new Set(input.found ?? []);
  const fixed: string[] = [];
  const still: string[] = [];
  for (const e of input.entries ?? []) {
    if (found.has(e.id)) {
      if (e.first_review !== input.reviewId) still.push(e.id);
      continue;
    }
    if (isLedgerSettled(e.status)) continue;
    if (!inScope.has(e.pane) || !done.has(e.role)) continue;
    if ((input.unchecked?.[e.role] ?? []).includes(e.pane)) continue;
    fixed.push(e.id);
  }
  return { fixed, still };
}
/// The entry a reference names: its display id first (the entry the ledger
/// holds under that id), then its permanent uid, then an old display id it
/// keeps as an alias (records.ts, migrate.ts).
export function findEntryRef(entries: LedgerEntry[], ref: string): LedgerEntry | null {
  const want = String(ref ?? "").trim();
  if (!want) return null;
  return (
    entries.find((e) => e.id === want) ??
    entries.find((e) => e.uid === want) ??
    entries.find((e) => (e.aliases ?? []).includes(want)) ??
    null
  );
}


/// Is this finding `new` or `still`, and which ledger entry does it belong to?
/// A reviewer may name the entry itself (the brief shows it the ledger after
/// its first report); otherwise the fingerprint matches it.
export function matchLedger(
  entries: LedgerEntry[],
  want: { role: string; pane: number; message: string; ledger_id?: string | null },
): LedgerEntry | null {
  const wanted = String(want.ledger_id ?? "").trim();
  if (wanted) return findEntryRef(entries ?? [], wanted);
  const fp = fingerprint(want.role, want.pane, want.message);
  return (entries ?? []).find((e) => e.fingerprint === fp) ?? null;
}

// ── Severity ────────────────────────────────────────────────────────────────

const SEVERITY_RANK: Record<string, number> = { BLOCKER: 3, MAJOR: 2, MINOR: 1 };

/// The worst severity among the entries that still need work, or null.
export function worstOpen(entries: LedgerEntry[]): Severity | null {
  let worst: Severity | null = null;
  for (const e of entries ?? []) {
    if (isLedgerSettled(e.status)) continue;
    if (!worst || SEVERITY_RANK[e.severity] > SEVERITY_RANK[worst]) worst = e.severity;
  }
  return worst;
}

/// A blocker or a major is still open: what the round cap counts.
export function hasOpenBlockerOrMajor(entries: LedgerEntry[]): boolean {
  const worst = worstOpen(entries);
  return worst === "BLOCKER" || worst === "MAJOR";
}

// ── Review completion and closing ───────────────────────────────────────────

/// Every enabled role of the review has reached a terminal state.
export function rolesFinished(roles: RoleState[]): boolean {
  const list = roles ?? [];
  return list.length > 0 && list.every((r) => isRoleDone(r.status));
}

/// Roles whose result can be trusted (they finished and were not stopped).
export function rolesWithResult(roles: RoleState[]): string[] {
  return (roles ?? [])
    .filter((r) => r.status === "clear" || r.status === "findings")
    .map((r) => r.role);
}

/// Why the run cannot close yet; empty means it can (PLAN.md, Closing). The
/// final review must have finished with every enabled reviewer reporting no
/// finding, and every ledger entry must be fixed, resolved by evidence or
/// waived.
export function closingReasons(
  review: { kind: ReviewKind; status: string } | null,
  roles: RoleState[],
  entries: LedgerEntry[],
): string[] {
  const reasons: string[] = [];
  if (!review || review.kind !== "final") reasons.push("no final review has run on the latest revisions");
  else if (review.status !== "done") reasons.push(`the final review is ${review.status}`);
  const bad = (roles ?? []).filter((r) => r.status !== "clear");
  if (bad.length) {
    reasons.push(
      `${bad.length} reviewer${bad.length === 1 ? "" : "s"} did not report clear in the final review ` +
        `(${bad.map((r) => `${r.role}: ${r.status}`).join(", ")})`,
    );
  }
  const unsettled = (entries ?? []).filter((e) => !isLedgerSettled(e.status));
  if (unsettled.length) {
    reasons.push(
      `${unsettled.length} ledger ${unsettled.length === 1 ? "entry is" : "entries are"} not fixed, ` +
        `resolved by evidence or waived (${unsettled
          .slice(0, 8)
          .map((e) => `${e.id} ${e.status}${e.pending_resolution ? ` (${e.pending_resolution.id} ${e.pending_resolution.disputed ? "disputed" : "pending"})` : ""}`)
          .join(", ")})`,
    );
  }
  // A pending or disputed resolution is NOT settled: only the originator's
  // agreement or the owner applies it (docs/WRITER.md, Originating-Reviewer
  // Agreement).
  const pending = (entries ?? []).filter((e) => e.pending_resolution);
  if (pending.length) {
    reasons.push(
      `${pending.length} ledger ${pending.length === 1 ? "entry waits" : "entries wait"} for the originating reviewer's ` +
        `agreement or the owner's decision (${pending.slice(0, 8).map((e) => e.id).join(", ")})`,
    );
  }
  return reasons;
}

/// Why the run must pause for the owner, or null (PLAN.md, Round cap): more
/// than `roundCap` change reviews have left a blocker or a major open, or the
/// same ledger entry has regressed twice.
export function ownerPauseReason(
  entries: LedgerEntry[],
  changeReviewsDone: number,
  roundCap: number,
): string | null {
  const twice = (entries ?? []).find((e) => (Number(e.regressions) || 0) >= 2 && !isLedgerSettled(e.status));
  if (twice) {
    return `${twice.id} has regressed ${twice.regressions} times (${twice.severity}: ${twice.message})`;
  }
  const cap = Math.max(1, Math.floor(roundCap) || 1);
  if (changeReviewsDone >= cap && hasOpenBlockerOrMajor(entries)) {
    const worst = worstOpen(entries);
    return `${changeReviewsDone} change review${changeReviewsDone === 1 ? "" : "s"} have run and a ${worst} is still open (round cap ${cap})`;
  }
  return null;
}

// ── Labels ──────────────────────────────────────────────────────────────────

export function reviewLabel(kind: ReviewKind, round: number): string {
  if (kind === "full") return "Round 1 · full pass";
  if (kind === "final") return "Final review · every pane";
  return `Change review ${Math.max(1, round)}`;
}

/// The scene a pane belongs to, from its label (`S4-01` → `S4`). Used by the
/// 180° check, which only compares panes of the same scene.
export function sceneOf(label: string): string {
  const m = String(label ?? "").match(/^([A-Za-z]*\d+)/);
  return m ? m[1].toUpperCase() : "";
}

// ── Counting ────────────────────────────────────────────────────────────────

/// Open ledger entries (not fixed, resolved by evidence or waived).
export function openCount(entries: LedgerEntry[]): number {
  return (entries ?? []).filter((e) => !isLedgerSettled(e.status)).length;
}

export function countByStatus(entries: LedgerEntry[]): Record<LedgerStatus, number> {
  const out = {
    open: 0,
    fixed: 0,
    "resolved-by-evidence": 0,
    "needs-decision": 0,
    waived: 0,
  } as Record<LedgerStatus, number>;
  for (const e of entries ?? []) if (out[e.status] !== undefined) out[e.status]++;
  return out;
}

export function countBySeverity(items: Pick<Finding, "severity">[]): Record<Severity, number> {
  const out = { BLOCKER: 0, MAJOR: 0, MINOR: 0 } as Record<Severity, number>;
  for (const f of items ?? []) if (out[f.severity] !== undefined) out[f.severity]++;
  return out;
}
