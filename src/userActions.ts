// What the OWNER can do from the Storyboards page, as opposed to what a
// session can do through an MCP tool: record a change, adjust the pane boxes
// on a page image, and waive a MINOR finding. The waiver lives here and
// nowhere else — only the user may waive, and only a MINOR, so it must not be
// reachable as a tool (PLAN.md, Closing).

import { submitChange, tick, waiveLedgerEntry } from "./flow";
import { type Choice, choicesOf, paneHistory, putChoices } from "./history";
import { getLedgerEntry, ledgerLite } from "./records";
import { appendActivity, clip, getDrawing, getImageMeta, getPanes, listReviews, nowIso, putDrawing, putPanes, putRun, requireRun } from "./store";
import { openCount } from "./rules";
import { recordOwnerWaiver, requestLedgerStatus } from "./room";
import { type Pane, LIMITS, isLedgerSettled, isLive, runMode } from "./types";
import { argsOf, boxArg, idList, intList, isObj, onlyKeys, optBool, optString, paneArg, reqInt, reqString } from "./validate";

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

/// `POST /version/use`: the owner makes any version of a pane its drawing (the
/// Pane history tab), whatever the arbiter said of it. What that version was
/// asked to fix counts as fixed on the owner's word; what an earlier choice of
/// theirs had settled, and this one does not carry, is open again. For a run that
/// stands still: while it works, a review or the fix desk may be on the pane.
export function useVersion(body: unknown, by: string): Record<string, unknown> {
  const a = argsOf(body, ["id", "pane", "version", "sha"]);
  const run = requireRun(a.id);
  if (isLive(run)) throw new Error("This run is working right now, so its drawings are not changed under it. Choose a version when it has closed or is paused.");
  const pane = paneArg(a, "pane", run.pane_count);
  const h = paneHistory(run, pane);
  const n = reqInt(a, "version", 1, Math.max(1, h.versions.length));
  const v = h.versions[n - 1];
  // The page may be older than the list.
  if (v.sha !== reqString(a, "sha", 128)) throw new Error("The versions of this pane have changed. Look at the list again.");
  if (v.current) throw new Error(`Version ${n} is the current drawing already.`);
  if (!v.path || !getImageMeta(v.sha)) throw new Error(`The file of version ${n} is not known any more.`);
  const was = h.versions.find((x) => x.current) ?? null;

  const next: Pane[] = getPanes(run.id, run.sb_rev).map((p) => (p.index === pane ? { ...p, image: v.sha, image_path: v.path } : { ...p }));
  run.sb_rev = (Number(run.sb_rev) || 0) + 1;
  putPanes(run.id, run.sb_rev, next);
  run.updated_at = nowIso();
  putRun(run);
  if (runMode(run) === "write") {
    const doc = getDrawing(run.id);
    if (doc) {
      doc.drawn[h.label] = { path: v.path, sha: v.sha, at: nowIso() };
      doc.updated_at = nowIso();
      putDrawing(doc);
    }
  }

  const now = () => requireRun(run.id);
  const mine = v.asks.map((x) => x.ledger_id);
  const chosen = choicesOf(run.id, pane);
  const before = was ? [...chosen].reverse().find((c) => c.sha === was.sha) : undefined;
  const reopened: string[] = [];
  for (const id of before?.fixed ?? []) {
    const e = getLedgerEntry(run.id, id);
    if (mine.includes(id) || !e || e.status !== "fixed" || e.settled?.kind !== "owner") continue;
    requestLedgerStatus(now(), id, "open", { kind: "owner", by }, `the owner went back from version ${was!.n} of ${h.label} to version ${n}`);
    reopened.push(id);
  }
  const fixed: string[] = [];
  for (const id of mine) {
    const e = getLedgerEntry(run.id, id);
    if (!e || isLedgerSettled(e.status)) continue;
    requestLedgerStatus(now(), id, "fixed", { kind: "owner", by }, `the owner chose version ${n} of ${h.label} (${v.ticket_id ?? "its first drawing"})`);
    fixed.push(id);
  }
  putChoices(run.id, pane, [...chosen, { sha: v.sha, at: nowIso(), by, fixed } satisfies Choice]);
  const fresh = now();
  fresh.open_findings = openCount(ledgerLite(run.id));
  fresh.updated_at = nowIso();
  putRun(fresh);
  appendActivity(run.id, clip(`The owner chose version ${n} of ${h.label}: storyboard r${fresh.sb_rev}${fixed.length ? `; ${fixed.join(", ")} fixed` : ""}${reopened.length ? `; ${reopened.join(", ")} open again` : ""}`, LIMITS.activityLine), "info");
  return { pane, label: h.label, version: n, sb_rev: fresh.sb_rev, fixed, reopened, open_findings: fresh.open_findings };
}
