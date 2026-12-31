// CORE REVIEWERS FIRST (1.23.0; docs/WRITER.md, Core Reviewers First). Anatomy,
// environment, geospatial and (1.24.0) objects look before anybody else, and only what they find
// is fixed until none of their findings is open on any pane. Then the other
// reviewers look, in a review of their own, at every pane that changed since
// they last did (`run.later_panes`). A drawing that changes after that goes
// past the core reviewers first again.
//
// Autonomous runs only, and only when both kinds of reviewer are enabled;
// `settings.core_first: false` has everybody look at once.

import { ledgerLite } from "./records";
import { getPanes, listReviews } from "./store";
import { type LedgerLite, type Review, type ReviewKind, type ReviewerRole, type Run, isAutonomous, isLedgerSettled } from "./types";

export const CORE_ROLES: readonly string[] = ["anatomy", "environment", "geospatial", "objects"];

export function staged(run: Run): boolean {
  if (!isAutonomous(run) || run.settings.core_first === false) return false;
  const core = run.settings.roles.filter((r) => CORE_ROLES.includes(r)).length;
  return core > 0 && core < run.settings.roles.length;
}

/// Panes the other reviewers have not seen as they are now.
export function laterPanes(run: Run): number[] {
  return run.later_panes ?? [];
}

/// Have the core reviewers nothing open on any pane, and did all of them finish
/// the last review they were in?
export function coreApproved(run: Run): boolean {
  if (ledgerLite(run.id).some((e) => CORE_ROLES.includes(e.role) && !isLedgerSettled(e.status))) return false;
  const last = [...listReviews(run)].reverse().find((r) => r.status === "done" && r.stage !== "rest" && r.stage !== "objects");
  return !!last && !Object.values(last.roles).some((r) => CORE_ROLES.includes(r.role) && r.status === "failed");
}

/// Is only what the core reviewers found worked on now?
export function coreOnly(run: Run): boolean {
  return staged(run) && !coreApproved(run);
}

/// The entries that are worked on now.
export function workable<T extends LedgerLite>(run: Run, rows: T[]): T[] {
  return coreOnly(run) ? rows.filter((e) => CORE_ROLES.includes(e.role)) : rows;
}

/// Who may be asked about a pane now.
export function askable(run: Run): ReviewerRole[] {
  return coreOnly(run) ? run.settings.roles.filter((r) => CORE_ROLES.includes(r)) : run.settings.roles;
}

/// Which reviewers a review that starts now gets. A last review of a run whose
/// core reviewers are content has everybody.
export function stageFor(run: Run, kind: ReviewKind): "core" | null {
  if (!staged(run)) return null;
  return kind === "final" && coreApproved(run) ? null : "core";
}

export function rolesFor(run: Run, stage: Review["stage"]): ReviewerRole[] {
  if (!stage) return run.settings.roles;
  if (stage === "objects") return ["objects"];
  return run.settings.roles.filter((r) => CORE_ROLES.includes(r) === (stage === "core"));
}

/// Is this one of the last looks of a run on its way to its end? What they find
/// is reported, not worked.
export function isLastLook(run: Run, reviewId: string): boolean {
  return !!run.closing && (run.closing.final_review_id === reviewId || run.closing.others_review_id === reviewId);
}

/// Has the drawing of a pane changed since the other reviewers last saw it?
function changedForOthers(run: Run): (pane: number) => boolean {
  const theirs = listReviews(run).filter((r) => r.status === "done" && r.stage !== "core" && r.stage !== "objects").reverse();
  const now = getPanes(run.id, run.sb_rev);
  return (pane) => {
    const seen = theirs.find((r) => r.scope.includes(pane));
    return !seen || (getPanes(run.id, seen.sb_rev)[pane]?.image ?? null) !== (now[pane]?.image ?? null);
  };
}

/// A review is done: which panes the other reviewers still have to see.
export function noteSeen(run: Run, review: Review): void {
  if (review.stage === "objects") return;
  if (review.stage === "core") {
    // A last review looks at every pane again; the others only owe what changed.
    const scope = review.kind === "final" ? review.scope.filter(changedForOthers(run)) : review.scope;
    run.later_panes = [...new Set([...laterPanes(run), ...scope])].sort((a, b) => a - b);
  }
  else if (laterPanes(run).length) run.later_panes = laterPanes(run).filter((p) => !review.scope.includes(p));
}

/// The change reviews that count towards the round cap: the core reviewers and
/// the others each have the cap for themselves.
export function changesDone(run: Run): number {
  const reviews = listReviews(run);
  const first = reviews.findIndex((r) => r.stage === "rest" && r.status === "done");
  return reviews.slice(first + 1).filter((r) => r.kind === "change" && r.status === "done" && r.stage !== "rest" && r.stage !== "objects").length;
}

/// The changes the other reviewers have not seen yet.
export function laterChanges(run: Run): string[] {
  const reviews = listReviews(run).filter((r) => r.status === "done" && r.stage !== "objects");
  let from = 0;
  reviews.forEach((r, i) => {
    if (r.stage !== "core") from = i + 1;
  });
  return [...new Set(reviews.slice(from).flatMap((r) => r.change_ids))];
}
