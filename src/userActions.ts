// What the OWNER can do from the Storyboards page, as opposed to what a
// session can do through an MCP tool: record a change, adjust the pane boxes
// on a page image, and waive a MINOR finding. The waiver lives here and
// nowhere else — only the user may waive, and only a MINOR, so it must not be
// reachable as a tool (PLAN.md, Closing).

import { submitChange, tick, waiveLedgerEntry } from "./flow";
import { ledgerLite } from "./records";
import { appendActivity, clip, getPanes, listReviews, nowIso, putPanes, putRun, requireRun } from "./store";
import { openCount } from "./rules";
import { recordOwnerWaiver } from "./room";
import { type Pane, LIMITS } from "./types";
import { argsOf, boxArg, idList, intList, isObj, onlyKeys, optBool, optString, reqString } from "./validate";

/// `POST /change`: the owner's Record change form. Same rules as a session's
/// `sbr_submit_change`, recorded as `user:<id>`.
export function recordUserChange(body: unknown, by: string): Record<string, unknown> {
  const a = argsOf(body, ["id", "summary", "panes", "env_touched", "items", "set_states"]);
  const run = requireRun(a.id);
  const out = submitChange(
    run,
    {
      summary: reqString(a, "summary", LIMITS.summary),
      panes: intList(a, "panes", 0, Math.max(0, run.pane_count - 1), LIMITS.panes),
      env_touched: optBool(a, "env_touched", false),
      items: idList(a, "items", 200),
      set_states: idList(a, "set_states", 200),
    },
    by,
  );
  return {
    change: out.change,
    review: {
      id: out.review.id,
      label: out.review.label,
      status: out.review.status,
      scope: out.review.scope,
      batch_deadline: out.review.batch_deadline,
    },
    joined: out.joined,
    superseded: out.superseded,
  };
}

/// `POST /waive`: waive one MINOR ledger entry. A settled ledger then lets
/// the final review start on the next tick, which is why this ticks after.
export function waiveFinding(body: unknown, by: string): Record<string, unknown> {
  const a = argsOf(body, ["id", "ledger_id", "note"]);
  const run = requireRun(a.id);
  const entry = waiveLedgerEntry(run, reqString(a, "ledger_id", 40), by, optString(a, "note", LIMITS.note));
  // The owner's decision, on the finding's room channel with its rationale.
  recordOwnerWaiver(requireRun(run.id), entry.id, by, entry.note);
  const after = requireRun(run.id);
  tick(after);
  const fresh = requireRun(after.id);
  return {
    entry,
    open_findings: openCount(ledgerLite(fresh.id)),
    run: { id: fresh.id, status: fresh.status, phase: fresh.phase },
  };
}

/// `POST /panes`: adjust the pane rectangles the orchestrator proposed on the
/// page images. An adjustment makes a NEW storyboard revision, so what a
/// finished review pointed at stays exactly as it was. Refused while a review
/// is batching or running: that is a change, and a change goes through the
/// Record change form so the right panes are re-reviewed.
export function adjustPaneBoxes(body: unknown, by: string): Record<string, unknown> {
  const a = argsOf(body, ["id", "boxes"]);
  const run = requireRun(a.id);
  if (run.status === "closed" || run.status === "cancelled" || run.status === "failed") {
    throw new Error(`run ${run.id} is ${run.status}; its panes cannot be adjusted`);
  }
  const busy = listReviews(run).find((r) => r.status === "batching" || r.status === "running");
  if (busy) {
    throw new Error(
      `${busy.label} is ${busy.status}: adjust the boxes before a review runs. To change the ` +
        "storyboard now, redraw it and use Record change instead.",
    );
  }
  const current = getPanes(run.id, run.sb_rev);
  if (!current.length) throw new Error(`run ${run.id} has no panes registered yet`);

  if (!Array.isArray(a.boxes) || a.boxes.length === 0) {
    throw new Error("boxes is required: one entry per pane you moved");
  }
  if (a.boxes.length > LIMITS.panes) {
    throw new Error(`boxes has ${a.boxes.length} entries, over the limit of ${LIMITS.panes}`);
  }

  const next: Pane[] = current.map((p) => ({ ...p }));
  const moved: string[] = [];
  for (const [i, raw] of (a.boxes as unknown[]).entries()) {
    const where = `boxes[${i}]`;
    if (!isObj(raw)) throw new Error(`${where} must be an object`);
    onlyKeys(raw, ["index", "label", "box"], where);
    const label = optString(raw, "label", LIMITS.paneLabel, where);
    const pane =
      raw.index === undefined || raw.index === null
        ? next.find((p) => p.label === label)
        : next[Number(raw.index)];
    if (!pane) {
      throw new Error(
        `${where} names no pane of storyboard r${run.sb_rev}; use an index from 0 to ${next.length - 1} ` +
          "or a pane label",
      );
    }
    if (!pane.page_image) {
      throw new Error(
        `${where}: pane ${pane.label} is its own image, so it has no rectangle on a page to adjust`,
      );
    }
    const box = boxArg(raw, "box", where);
    if (!box) throw new Error(`${where}.box is required`);
    pane.box = box;
    moved.push(pane.label);
  }

  const sbRev = (Number(run.sb_rev) || 0) + 1;
  putPanes(run.id, sbRev, next);
  run.sb_rev = sbRev;
  run.pane_count = next.length;
  run.now = clip(`Storyboard r${sbRev}: ${moved.length} pane boxes adjusted`, LIMITS.activityLine);
  run.updated_at = nowIso();
  putRun(run);
  appendActivity(
    run.id,
    `${by} adjusted ${moved.length} pane box${moved.length === 1 ? "" : "es"} (${moved.slice(0, 10).join(", ")}) → storyboard r${sbRev}`,
    "info",
  );
  return { sb_rev: sbRev, pane_count: next.length, adjusted: moved };
}
