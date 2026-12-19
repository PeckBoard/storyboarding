// A ledger entry and its finding written straight into the store, for tests
// whose subject is what happens AFTER a reviewer filed a finding (a redraw of
// open entries, the routing after triage) and not the reviewer's own calls.

import { getFindings, getLedger, getRun, listReviews, nowIso, putFindings, putLedger } from "../src/store";
import type { LedgerStatus, ReviewerRole, Severity } from "../src/types";

export interface SeedEntry {
  pane: number;
  message: string;
  fix?: string;
  evidence?: string;
  role?: ReviewerRole;
  severity?: Severity;
  status?: LedgerStatus;
  /// The review that found it (default: the run's first review).
  reviewId?: string;
}

/// Write one ledger entry plus the finding behind it; returns its ledger id.
export function seedEntry(runId: string, f: SeedEntry): string {
  const run = getRun(runId)!;
  const reviewId = f.reviewId ?? listReviews(run)[0].id;
  const ledger = getLedger(runId);
  const id = `SB-F${String(ledger.next).padStart(3, "0")}`;
  const role = f.role ?? "framing";
  const severity = f.severity ?? "MAJOR";
  ledger.entries[id] = {
    id,
    status: f.status ?? "open",
    role,
    pane: f.pane,
    severity,
    message: f.message,
    fingerprint: f.message.toLowerCase(),
    first_review: reviewId,
    last_review: reviewId,
    regressions: 0,
    waiver: null,
    note: "",
    updated_at: nowIso(),
  };
  ledger.next += 1;
  putLedger(ledger);
  putFindings(runId, reviewId, [
    ...getFindings(runId, reviewId),
    {
      id: `fd-${id}`,
      ledger_id: id,
      role,
      pane: f.pane,
      box: null,
      map_pin: null,
      object_id: null,
      wall_id: null,
      severity,
      message: f.message,
      evidence: f.evidence ?? "",
      fix: f.fix ?? "",
      computed: false,
      kind: null,
      created_at: nowIso(),
    },
  ]);
  return id;
}
