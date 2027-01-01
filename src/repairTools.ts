// The repair tools (docs/WRITER.md, Repair Tools): what the owner's own chat
// session may do to a broken run when the owner asks for it.
//
//   sbr_repair_check    what is wrong with a run, and which tool fixes it
//   sbr_migrate         the page's storage migration, one step per call
//   sbr_restore_origin  the page's Restore finding…
//   sbr_repair_findings the same for EVERY lost finding of a run, and every
//                       index row the run lost (lost.ts), in bounded steps
//   sbr_resume          the page's Resume run…
//
// They add no repair of their own: each runs the page route's code
// (migrate.ts, restore.ts, resume.ts) with its backup, verification,
// rollback and guards. What this file adds:
//   - every session of any run, and every subagent of one, is refused
//     (tools.ts `refuseRunSession`, strict);
//   - a write needs two calls: a dry run (the default; it writes nothing)
//     answers a `confirm` token made from the run's current state and the
//     arguments, and the apply is refused without the token that still
//     matches. The token guards against acting on a changed run; it is not a
//     secret;
//   - who did it: `repair by session <id>` (provenance.ts).
// Nothing here settles, waives or reopens a finding, accepts a fix, decides
// in the room or raises the round cap: those stay the owner's, on the page.

import { LEGACY_MESSAGE, isLegacyRun, migrationMarker } from "./legacy";
import { type Lost, entryOf, findLost, labelOps, lostLinks, ownEntry } from "./lost";
import { isBusyError } from "./lock";
import { migratePreview, migrateStep, migrationState } from "./migrate";
import { repairBy, repairLine } from "./provenance";
import { abandonedIntents, findingRows, findingsLite, isObj, ledgerLite, ledgerNext, ledgerRows, readShards, readSweepItem, repairIntents, rget, shortHash, sweepHeadKey, sweepItemKey, sweepsLite, withoutDigestWrites } from "./records";
import { reindexRow, restoreOriginRoute, rewriteDocs } from "./restore";
import { openCount } from "./rules";
import { type SweepItem, syncSweepOwed } from "./sweep";
import { MORE_ROUNDS_MAX, ONLY_MAX, TRIAL_MAX, RESUME_NOTE_MAX, failedRoles, isResumable, previewResume, resumeRun, sweepItemIssue } from "./resume";
import { appendActivity, clip, getDrawing, getReview, listReviews, listRuns, putReview, putRun, requireRun } from "./store";
import { NOT_RUN_SESSIONS, callerSessionId, refuseRunSession, runOf, sessionParents } from "./tools";
import { type Run, LIMITS, isAutonomous } from "./types";
import { argsOf, optBool, optString, reqString } from "./validate";
import { artistPending } from "./writeTools";

/// Sweep items of one run the check reads one by one, the problems of one
/// kind it lists, and the time a check over every run may take.
export const CHECK_LIMITS = { sweeps: 100, listed: 20, runs: 100, ms: 8000 } as const;

const CONFIRM_MAX = 80;

// ── The caller and the token ────────────────────────────────────────────────

function repairCaller(context: any, action: string): string {
  refuseRunSession(context, action, true);
  return repairBy(callerSessionId(context));
}

function tokenOf(tool: string, runId: string, args: unknown[], state: string): string {
  return `rc_${shortHash(JSON.stringify([tool, runId, args, state]))}`;
}

/// The two arguments every write tool has. `dry_run` defaults to true.
function applyArgs(a: Record<string, any>): { dry: boolean; confirm: string } {
  const dry = optBool(a, "dry_run", true);
  const confirm = optString(a, "confirm", CONFIRM_MAX);
  if (!dry && !confirm) {
    throw new Error("applying needs the confirm token of a dry run; run the dry run first (dry_run: true), then call again with dry_run: false and its confirm");
  }
  return { dry, confirm };
}

function checkToken(given: string, want: string): void {
  if (given !== want) {
    throw new Error("the confirm token does not match: the run or the arguments changed since that dry run, and nothing was written; run the dry run again");
  }
}

const APPLY_NEXT = "Nothing was written. To apply exactly this, call again with the same arguments, dry_run: false and this confirm token.";

// ── Half-done writes ────────────────────────────────────────────────────────

/// A write cut off part-way left its intent. The page's apply finishes it
/// before it looks at anything; here that is a step of its own, so the dry
/// run of the repair shows the state the repair will really start from. Null
/// when there is none.
function finishHalfDone(tool: string, run: Run, dry: boolean, confirm: string, by: string): Record<string, unknown> | null {
  if (isLegacyRun(run.id)) return null; // read-only until migrated
  const left = abandonedIntents(run.id);
  if (!left.length) return null;
  const token = tokenOf(tool, run.id, ["half-done writes"], JSON.stringify(left));
  const writes = left.slice(0, CHECK_LIMITS.listed).map(({ key, value }) => ({
    id: key,
    label: isObj(value) && typeof value.label === "string" ? value.label : "",
    documents: isObj(value) && Array.isArray(value.ops) ? value.ops.slice(0, 50).map((o: any) => `${o?.op} ${o?.c}/${o?.k ?? o?.base}`) : [],
  }));
  const base = { run_id: run.id, step: "finish_half_done_writes", half_done_writes: left.length, writes };
  if (dry) {
    return { ...base, dry_run: true, confirm: token, next: `${left.length} half-done write(s) must be finished first; this step does only that. ${APPLY_NEXT}` };
  }
  checkToken(confirm, token);
  const done = repairIntents(run.id);
  note(run.id, by, `finished ${done.finished.length} half-done write(s)${done.discarded.length ? `, dropped ${done.discarded.length} malformed` : ""}`);
  return { ...base, dry_run: false, applied: true, finished: done.finished.length, discarded: done.discarded.length, next: "The half-done writes are finished. Now run the dry run again for the repair itself." };
}

/// One activity line naming the session. The repair is done by then: a
/// failure here must not report it as failed.
function note(runId: string, by: string, text: string): void {
  try {
    appendActivity(runId, repairLine(by, text), "info");
  } catch (_e) {
    // the repair's own records name the session too
  }
}

// ── sbr_migrate ─────────────────────────────────────────────────────────────

export function toolMigrate(args: any, context: any): unknown {
  const by = repairCaller(context, "migrate a run");
  const a = argsOf(args, ["run_id", "dry_run", "confirm", "abort"]);
  const run = runOf(reqString(a, "run_id", 80));
  const abort = optBool(a, "abort");
  const { dry, confirm } = applyArgs(a);
  const token = (state: string) => tokenOf("sbr_migrate", run.id, [abort], state);

  if (dry) {
    const p = migratePreview(run.id, abort);
    if (p.state === null) {
      return { run_id: run.id, dry_run: true, done: true, nothing_to_do: true, report: p.report, progress: p.progress, next: "This run is already in the current storage layout; there is nothing to migrate." };
    }
    const would = abort
      ? p.progress?.phase === "backup" || p.progress?.phase === "discard"
        ? "roll the unfinished migration back: remove its backup parts if the backup is not complete, else restore every old document from it"
        : "restore every old document from the backup and remove every new one; the run ends rolled_back, still read-only"
      : p.progress && p.report?.state === "migrating"
        ? `continue the migration from ${p.progress.phase} at ${p.progress.cursor} of ${p.progress.total}`
        : "back up every old document, write the new records, verify them against the plan, and restore everything on a mismatch";
    return { run_id: run.id, dry_run: true, abort, would, report: p.report, progress: p.progress, confirm: token(p.state), next: `${APPLY_NEXT} Each call does one bounded step.` };
  }

  if (!abort && !isLegacyRun(run.id)) {
    return { run_id: run.id, dry_run: false, done: true, nothing_to_do: true, next: "This run is already in the current storage layout; there is nothing to migrate." };
  }
  const step = migrateStep(run.id, { abort, by, guard: (state) => checkToken(confirm, token(state)) });
  const base = { run_id: run.id, dry_run: false, abort, done: step.done, state: step.report.state, progress: step.progress };
  const state = step.done ? null : migrationState(run.id);
  if (state) {
    return { ...base, confirm: token(state), next: "One step is done and the migration is not finished: call again with the same arguments and THIS confirm token, until done is true. The run stays read-only meanwhile." };
  }
  const ok = step.report.state === "migrated";
  return {
    ...base,
    report: step.report,
    next: ok
      ? "Migrated and verified. Call sbr_repair_check for what is left to repair."
      : `The run is back in the old layout, still read-only (${step.report.error ?? "no reason recorded"}). Tell the owner before trying again.`,
  };
}

// ── sbr_restore_origin ──────────────────────────────────────────────────────

export function toolRestoreOrigin(args: any, context: any): unknown {
  const by = repairCaller(context, "restore a finding");
  const a = argsOf(args, ["run_id", "finding_id", "dry_run", "box", "evidence", "source", "confirm"]);
  const run = runOf(reqString(a, "run_id", 80));
  const fid = reqString(a, "finding_id", 120);
  const { dry, confirm } = applyArgs(a);
  if (isLegacyRun(run.id)) throw new Error(`${LEGACY_MESSAGE}, or with sbr_migrate`);
  const half = finishHalfDone("sbr_restore_origin", run, dry, confirm, by);
  if (half) return half;

  const body = { id: run.id, finding_id: fid, box: a.box, evidence: a.evidence, source: a.source };
  let state: string | null = null;
  const plan = restoreOriginRoute({ ...body, dry_run: true }, by, (s) => (state = s));
  if (state === null) return { ...plan, dry_run: dry }; // already restored
  const token = tokenOf("sbr_restore_origin", run.id, [fid, a.box ?? null, optString(a, "evidence", LIMITS.evidence), optString(a, "source", 400)], state);
  if (dry) return { ...plan, confirm: token, next: APPLY_NEXT };
  checkToken(confirm, token);
  const out = restoreOriginRoute({ ...body, dry_run: false }, by);
  note(run.id, by, `restored finding ${fid} as ${out.display_id}`);
  return { ...out, next: "Restored and verified. Call sbr_repair_check for what is left to repair." };
}

// ── sbr_repair_findings ─────────────────────────────────────────────────────

/// What one applying call repairs at most, and what one answer lists.
export const FINDINGS_STEP = { items: 20, ms: 6000, listed: 60 } as const;

type Action = "index_entry" | "index_finding" | "bind_finding" | "restore_finding" | "index_sweep";

interface Repair {
  action: Action;
  id: string;
  review_id: string | null;
  role: string;
  pane: number | null;
  /// The display id it has or carried.
  ledger_id: string | null;
  /// It gets a new display id: another entry has that one by now, or it never
  /// had an entry.
  new_id: boolean;
}

/// Every repair the run needs, in the order they are made: entries first, so
/// that a finding finds its own.
function repairsOf(run: Run): Repair[] {
  const lost = findLost(run, true);
  const taken = new Set(ledgerRows(run.id).flatMap((r) => [r.id, ...(r.aliases ?? [])]));
  const entries = lost.filter((l) => l.kind === "entry").map((l) => entryOf(run.id, l.id)!);
  const one = (l: Lost): Repair => {
    const base = { id: l.id, review_id: l.review_id, role: l.role, pane: l.pane };
    if (l.kind === "entry") {
      const id = entries.find((e) => e.uid === l.id)!.id;
      const again = taken.has(id);
      taken.add(id);
      return { ...base, action: "index_entry", ledger_id: id, new_id: again };
    }
    if (l.kind === "sweep") return { ...base, action: "index_sweep", ledger_id: null, new_id: false };
    if (l.record) return { ...base, action: "index_finding", ledger_id: strOf(rget("findings", `${run.id}/${l.id}`)?.ledger_id) || null, new_id: false };
    const item = readSweepItem(run.id, l.review_id!, l.id) as SweepItem;
    const own = ownEntry(run, l.review_id!, item, entries);
    return { ...base, action: own ? "bind_finding" : "restore_finding", ledger_id: own ? own.id : item.ledger_id || null, new_id: !own };
  };
  return lost.map(one);
}

/// Labels rewritten in one intent.
const RELABEL = 25;

/// The labels and counts kept beside the indexes, from what those hold now.
function recount(runId: string): string[] {
  const out: string[] = [];
  const labels = labelOps(requireRun(runId));
  for (let i = 0; i < labels.length; i += RELABEL) rewriteDocs(requireRun(runId), `relabel ${i}`, labels.slice(i, i + RELABEL));
  if (labels.length) out.push(`${labels.length} display id(s)`);
  const run = requireRun(runId);
  for (const review of listReviews(run)) {
    const found = findingsLite(runId, review.id);
    const before = JSON.stringify(review.roles);
    for (const role of Object.values(review.roles)) role.findings = found.filter((f) => f.role === role.role).length;
    if (review.status === "running" || review.status === "cancelled") syncSweepOwed(review, sweepsLite(runId, review.id));
    if (JSON.stringify(review.roles) === before) continue;
    putReview(review);
    out.push(review.label);
  }
  const open = openCount(ledgerLite(runId));
  if (run.open_findings !== open) {
    run.open_findings = open;
    putRun(run);
    out.push("the run");
  }
  return out;
}

function countsWrong(run: Run): boolean {
  return withoutDigestWrites(() => {
    if (labelOps(run).length) return true;
    for (const review of listReviews(run)) {
      const found = findingsLite(run.id, review.id);
      if (Object.values(review.roles).some((r) => (Number(r.findings) || 0) !== found.filter((f) => f.role === r.role).length)) return true;
    }
    return run.open_findings !== openCount(ledgerLite(run.id));
  });
}

const ACTION_TEXT: Record<Action, string> = {
  index_entry: "ledger entries stored without an index row: the row is put back",
  index_finding: "findings stored without an index row: the row is put back",
  bind_finding: "findings never saved whose ledger entry is there: recreated from the sweep item and bound to that entry, with its id",
  restore_finding: "findings and entries never saved: restored from the sweep item under a new id",
  index_sweep: "issue sweeps stored without an index row: the row is put back",
};

function tally(list: { action: Action }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of list) out[r.action] = (out[r.action] ?? 0) + 1;
  return out;
}

export function toolRepairFindings(args: any, context: any): unknown {
  const by = repairCaller(context, "repair the findings of a run");
  const a = argsOf(args, ["run_id", "dry_run", "confirm"]);
  const run = runOf(reqString(a, "run_id", 80));
  const { dry, confirm } = applyArgs(a);
  if (isLegacyRun(run.id)) throw new Error(`${LEGACY_MESSAGE}, or with sbr_migrate`);
  const half = finishHalfDone("sbr_repair_findings", run, dry, confirm, by);
  if (half) return half;

  const token = (list: Repair[]) => tokenOf("sbr_repair_findings", run.id, [], JSON.stringify([list.map((r) => [r.action, r.id]), ledgerNext(run.id), ledgerRows(run.id).length]));
  const list = withoutDigestWrites(() => repairsOf(run));
  const wrong = !list.length && countsWrong(run);
  // Hits whose finding only a display id names; a lost entry of that id, role
  // and pane is one of the repairs above.
  const gone = () => lostLinks(requireRun(run.id)).filter((l) => !list.some((r) => r.action === "index_entry" && r.role === l.role && r.pane === l.pane));
  const unrepairable = (links: ReturnType<typeof lostLinks>) =>
    links.length
      ? {
          not_repairable: {
            sweep_hits: links.length,
            listed: links.slice(0, FINDINGS_STEP.listed),
            note: "These panes were answered \"same problem\" in a sweep, but the finding that answer filed is not stored under that id. Nothing is invented for them: a reviewer has to look at the pane again.",
          },
        }
      : {};
  if (!list.length && !wrong) {
    return { run_id: run.id, dry_run: dry, done: true, nothing_to_do: true, ...unrepairable(gone()), next: "Every finding, entry and sweep of this run that can be found has its index row." };
  }
  if (dry) {
    const by_action = tally(list);
    return {
      run_id: run.id,
      status: run.status,
      dry_run: true,
      repairs: list.length,
      by_action,
      what: Object.keys(by_action).map((k) => `${by_action[k]} ${ACTION_TEXT[k as Action]}`),
      listed: list.slice(0, FINDINGS_STEP.listed),
      not_listed: Math.max(0, list.length - FINDINGS_STEP.listed),
      ...(wrong ? { recount: "Only display ids shown beside a uid, or the counts of the run or its reviews, are wrong; they are put right." } : {}),
      ...unrepairable(gone()),
      left_empty: "A recreated finding has no box and no evidence: the sweep item does not keep them. They stay empty and the finding says so.",
      confirm: token(list),
      next: `${APPLY_NEXT} Each call repairs up to ${FINDINGS_STEP.items} and answers the next confirm token until done is true. No finding is settled, waived or reopened.`,
    };
  }
  checkToken(confirm, token(list));

  const t0 = Date.now();
  const did: (Repair & { display_id: string | null; backup: unknown })[] = [];
  const failed: { id: string; action: Action; error: string }[] = [];
  let tried = 0;
  for (const r of list) {
    if (did.length >= FINDINGS_STEP.items || Date.now() - t0 > FINDINGS_STEP.ms) break;
    tried++;
    try {
      const now = requireRun(run.id);
      if (r.action === "index_entry" || r.action === "index_sweep") {
        const display_id = reindexRow(now, { kind: r.action === "index_entry" ? "entry" : "sweep", id: r.id, review_id: r.review_id, record: true, role: r.role, pane: r.pane });
        did.push({ ...r, display_id, backup: null });
      } else {
        const out = restoreOriginRoute({ id: run.id, finding_id: r.id, dry_run: false, ...(r.action === "index_finding" ? {} : { source: "box and evidence are not on the sweep item" }) }, by, undefined, r.review_id) as Record<string, any>;
        did.push({ ...r, display_id: String(out.display_id), backup: out.backup ?? null });
      }
    } catch (e) {
      if (isBusyError(e)) throw e;
      failed.push({ id: r.id, action: r.action, error: clip(e instanceof Error ? e.message : String(e), 400) });
    }
  }
  // Every record is looked for again only once, at the end.
  const made = new Set(did.map((r) => `${r.action} ${r.id}`));
  const rest = list.filter((r) => !made.has(`${r.action} ${r.id}`));
  const left = tried < list.length ? rest : repairsOf(requireRun(run.id));
  // Nothing that is left can be repaired: say so instead of asking for ever.
  const done = !left.length || (tried === list.length && !did.length);
  const recounted = done ? recount(run.id) : [];
  if (did.length || recounted.length) {
    const n = tally(did);
    const said = Object.keys(n).map((k) => `${n[k]} ${k.replace("_", " ")}`).join(", ");
    note(run.id, by, `repaired lost findings: ${said || "nothing new"}${recounted.length ? `; counted again: ${recounted.join(", ")}` : ""}`);
  }
  const base = { run_id: run.id, dry_run: false, applied: did.length > 0 || recounted.length > 0, done, repaired: did.length, by_action: tally(did), items: did, ...(failed.length ? { failed } : {}), left: left.length };
  if (!done) return { ...base, confirm: token(left), next: "Not finished: call again with the same arguments and THIS confirm token, until done is true." };
  return {
    ...base,
    ...(recounted.length ? { recounted } : {}),
    ...unrepairable(lostLinks(requireRun(run.id))),
    next: left.length ? "What is left could not be repaired; `failed` says why. Nothing of it was changed. Tell the owner." : "Repaired and verified. Call sbr_repair_check for what is left to repair.",
  };
}

// ── sbr_resume ──────────────────────────────────────────────────────────────

export function toolResume(args: any, context: any): unknown {
  const by = repairCaller(context, "resume a run");
  const a = argsOf(args, ["run_id", "dry_run", "note", "model", "more_rounds", "trial_panes", "only_panes", "finish", "targets", "confirm"]);
  const run = runOf(reqString(a, "run_id", 80));
  const { dry, confirm } = applyArgs(a);
  const half = finishHalfDone("sbr_resume", run, dry, confirm, by);
  if (half) return half;

  const text = optString(a, "note", RESUME_NOTE_MAX);
  const model = optString(a, "model", 200);
  const rounds = a.more_rounds;
  const body = { id: run.id, note: text, model, ...(rounds !== undefined ? { more_rounds: rounds } : {}), ...(a.trial_panes !== undefined ? { trial_panes: a.trial_panes } : {}), ...(a.only_panes !== undefined ? { only_panes: a.only_panes } : {}), ...(a.finish !== undefined ? { finish: a.finish } : {}), ...(a.targets !== undefined ? { targets: a.targets } : {}) };
  const token = (state: string) => tokenOf("sbr_resume", run.id, [text, model, rounds ?? null, a.trial_panes ?? null, ...(a.targets === true ? [true] : []), ...(a.only_panes ? ["only", a.only_panes] : []), ...(a.finish === true ? ["finish"] : [])], state);
  if (dry) {
    const { state, ...p } = previewResume(body);
    return {
      run_id: run.id,
      dry_run: true,
      would_change: p,
      notes: "A session that is gone is replaced by a fresh one (session_id null: a fresh one, or the plugin looks it up). No ledger status changes. " +
        (p.only_panes
          ? `ONLY PANES ${p.only_panes.join(", ")} are fixed, once; then the run has its last review of every pane and closes by itself. Nobody is waited for.`
          : p.finish
          ? "NO MORE FIXES: the run has its last review of every pane if anything changed since the last one, and closes by itself."
          : p.trial_panes
          ? `TRIAL: fixes are made on panes ${p.trial_panes.join(", ")} only, then the run pauses for the owner.`
          : p.more_rounds
            ? `Up to ${p.more_rounds} more fix rounds on every pane with open findings.`
            : "The round cap stays as it is; an autonomous run past its cap goes to its arbiter, one last review and its close.") +
        (p.targets ? " TARGET PICTURES: before a pane is painted its reviewers agree on one picture of what it must show, and a scale reviewer and an objects reviewer join the reviews. OBJECT SHEETS: every object that is seen again gets one reference picture first, which the panes are painted from." : ""),
      confirm: token(state),
      next: APPLY_NEXT,
    };
  }
  const out = resumeRun(body, by, (state) => checkToken(confirm, token(state)));
  return {
    run_id: run.id,
    dry_run: false,
    applied: true,
    run: { status: out.run.status, phase: out.run.phase, now: out.run.now },
    sessions: out.sessions,
    stock: out.stock,
    next: "The run is going again; the plugin messages its sessions itself.",
  };
}

// ── sbr_repair_check ────────────────────────────────────────────────────────

export interface Problem {
  problem: string;
  /// Plain words.
  text: string;
  /// The tool that fixes it, or who has to.
  fix: string;
}

function strOf(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function storageProblem(run: Run): Problem | null {
  const m = migrationMarker(run.id);
  const state = m ? String(m.state) : "";
  const legacy = isLegacyRun(run.id);
  const fix = `sbr_migrate({ run_id: "${run.id}" })`;
  if (state === "rolled_back") {
    return { problem: "migration_rolled_back", text: `The storage migration was rolled back, so the run is still read-only: ${strOf(m.error) || "no reason recorded"}.`, fix: `Tell the owner why, then ${fix} to try again.` };
  }
  if (legacy && m && state !== "migrated") {
    return {
      problem: "migration_unfinished",
      text: `The storage migration stopped part-way, in ${state} at ${Number(m.cursor) || 0} of ${Number(m.total) || 0}; the run is read-only until it is finished or rolled back.`,
      fix: `${fix} carries it on; add abort: true to roll it back.`,
    };
  }
  if (legacy) return { problem: "old_storage_layout", text: "The run is in the old storage layout and read-only until it is migrated.", fix };
  if (m && state !== "migrated") return { problem: "migration_unfinished", text: `The storage migration is recorded as ${state}, not as finished.`, fix };
  return null;
}

function stopProblem(run: Run, ready: boolean): Problem | null {
  const after = ready ? "" : " after the repairs above";
  const resume = `sbr_resume({ run_id: "${run.id}" })${after}`;
  if (run.status === "needs-owner") {
    const why = strOf(run.owner_reason) || "no reason recorded";
    if (/\(round cap \d+\)/.test(why)) {
      return {
        problem: "round_cap",
        text: `The round cap was reached: ${why}.`,
        fix: isAutonomous(run) ? `${resume} puts the run back to work by the autonomous rules: the arbiter decides what is unsettled, one last review runs if anything changed, and the run closes with its report.` : `The owner settles the open findings on the Storyboards page; no tool raises the cap. ${resume} puts the run back to work with the cap unchanged, so it can pause again after the next change review.`,
      };
    }
    return { problem: "paused", text: `The run is paused for the owner${run.owner_pause ? ` (${run.owner_pause.kind})` : ""}: ${why}.`, fix: `Clear what it waits for, then ${resume}.` };
  }
  if (run.status === "failed") return { problem: "failed", text: `The run failed: ${strOf(run.error) || "no reason recorded"}.`, fix: `${resume}.` };
  if (run.status === "cancelled") return { problem: "cancelled", text: `The run was cancelled: ${strOf(run.now) || "no reason recorded"}.`, fix: `Only if the owner wants it back: ${resume}.` };
  return null;
}

/// The active review's broken sweep origins, from the two indexes and keyed
/// reads. An origin missing from the findings index costs one index
/// comparison; a wrong binding needs the item itself, so at most
/// CHECK_LIMITS.sweeps items are read (none when `deep` is false).
function sweepProblems(run: Run, deep: boolean): { problems: Problem[]; unchecked: number } {
  const rv = run.active_review_id;
  if (!rv) return { problems: [], unchecked: 0 };
  const fids = new Set(findingRows(run.id, rv).map((r) => r.fid));
  const swept = readShards("sweep", sweepHeadKey(run.id, rv))
    .rows.flat()
    .filter((r) => isObj(r) && typeof r.fid === "string")
    .map((r) => r.fid as string);
  const orphans = swept.filter((f) => !fids.has(f));
  const rest = swept.filter((f) => fids.has(f));
  const scan = deep ? [...orphans, ...rest].slice(0, CHECK_LIMITS.sweeps) : orphans.slice(0, CHECK_LIMITS.listed);
  const problems: Problem[] = [];
  for (const fid of scan) {
    const item = rget("sweep", sweepItemKey(run.id, rv, fid));
    const i = isObj(item) ? sweepItemIssue(run.id, rv, item, fids) : null;
    if (!i) continue;
    const owed = i.owed.length ? `; ${i.owed.length} sweep pane(s) are still owed for it` : "";
    if (i.kind === "missing_origin") {
      const holder = i.label_owner?.role ? `, and ${i.label} now belongs to ${i.label_owner.role} on pane ${i.label_owner.pane}` : "";
      const stored = isObj(rget("findings", `${run.id}/${fid}`));
      problems.push({
        problem: "missing_origin",
        text: stored
          ? `The ${i.role} finding ${fid} on pane ${i.pane} is stored, but lost its place in the review's index${owed}.`
          : `The ${i.role} finding ${fid} on pane ${i.pane} was never saved, but the issue sweep it opened was${holder}${owed}.`,
        fix: `sbr_restore_origin({ run_id: "${run.id}", finding_id: "${fid}" })`,
      });
    } else {
      problems.push({
        problem: "mis_bound_origin",
        text: `An issue sweep points at the wrong ledger entry: ${i.text}${owed}.`,
        fix: `No tool rebinds it. sbr_audit({ run_id: "${run.id}", finding_id: "${fid}" }) shows the records; tell the owner.`,
      });
    }
  }
  return { problems, unchecked: swept.length - scan.length };
}

/// Everything the run lost to calls that wrote an index at once, as ONE
/// problem: more than a missing origin or two is not repaired one by one.
function lostProblem(run: Run): Problem | null {
  const lost = findLost(run, false);
  const n = (kind: Lost["kind"], record: boolean) => lost.filter((l) => l.kind === kind && l.record === record).length;
  const [entries, findings, sweeps, unsaved] = [n("entry", true), n("finding", true), n("sweep", true), n("finding", false)];
  if (!entries && !findings && !sweeps && unsaved < 2) return null;
  const parts = [
    entries ? `${entries} ledger entr${entries === 1 ? "y" : "ies"}` : "",
    findings ? `${findings} finding${findings === 1 ? "" : "s"}` : "",
    sweeps ? `${sweeps} issue sweep${sweeps === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  return {
    problem: "lost_findings",
    text:
      (parts.length ? `${parts.join(", ")} of this run ${entries + findings + sweeps === 1 ? "is" : "are"} stored but in no index, so nothing shows them. ` : "") +
      (unsaved ? `${unsaved} finding(s) have an issue sweep but no record.` : ""),
    fix: `sbr_repair_findings({ run_id: "${run.id}" }) repairs all of them, in steps.`,
  };
}

/// Sessions the run still needs that are no longer in Peckboard.
function goneProblems(run: Run, alive: Map<string, unknown> | null, ready: boolean): Problem[] {
  if (!alive) return [];
  const needed: [string, string | null | undefined][] = [["orchestrator", run.session_id]];
  const review = run.active_review_id ? getReview(run.id, run.active_review_id) : null;
  if (review && (review.status === "running" || (review.status === "cancelled" && run.status === "cancelled"))) {
    for (const r of Object.values(review.roles)) {
      if ((r.status !== "clear" && r.status !== "findings") || Number(r.sweep_owed) > 0) needed.push([r.role, r.session_id]);
    }
  }
  if (run.phase === "environment") needed.push(["environment_builder", run.env_session_id]);
  if (run.artist_session_id && artistPending(getDrawing(run.id)).length) needed.push(["artist", run.artist_session_id]);
  const canResume = isResumable(run) || failedRoles(run).length > 0;
  return needed
    .filter(([, sid]) => !!sid && !alive.has(sid))
    .map(([role, sid]) => ({
      problem: "session_gone",
      text: `The ${role} session ${sid} no longer exists, and the run still needs it.`,
      fix: canResume
        ? `sbr_resume({ run_id: "${run.id}" })${ready ? "" : " after the repairs above"} starts a fresh one for the same job.`
        : "sbr_resume starts a fresh one, but only once the run has stopped or a role has failed; it is still live.",
    }));
}

/// One run's problems, in the order to fix them. READS ONLY.
export function checkRun(run: Run, alive: Map<string, unknown> | null, deep: boolean): { problems: Problem[]; notes: string[] } {
  const problems: Problem[] = [];
  const notes: string[] = [];
  const storage = storageProblem(run);
  if (storage) problems.push(storage);
  const legacy = isLegacyRun(run.id);
  const half = legacy ? 0 : abandonedIntents(run.id).length;
  if (half) {
    problems.push({ problem: "half_done_writes", text: `${half} write(s) stopped half-way.`, fix: `sbr_resume({ run_id: "${run.id}" }) finishes them as its first step, whatever the run's status.` });
  }
  if (run.status === "closed") return { problems, notes };
  if (run.repair_required && typeof run.repair_required === "object") {
    problems.push({ problem: "repair_required", text: `A repair is recorded as required: ${strOf(run.repair_required.reason) || "no reason recorded"}.`, fix: "No tool clears this; tell the owner." });
  }
  if (legacy) notes.push("Issue sweeps are checked once the run is migrated.");
  else {
    const lost = deep ? lostProblem(run) : null;
    if (lost) problems.push(lost);
    const s = sweepProblems(run, deep);
    problems.push(...s.problems.slice(0, CHECK_LIMITS.listed));
    if (s.problems.length > CHECK_LIMITS.listed) notes.push(`${s.problems.length - CHECK_LIMITS.listed} more broken sweep origin(s) are not listed.`);
    if (s.unchecked > 0) notes.push(`${s.unchecked} issue sweep(s) were not checked for a wrong binding; ${deep ? "the dry run of sbr_resume checks all of them" : "check this run on its own"}.`);
  }
  const ready = problems.length === 0;
  const stop = stopProblem(run, ready);
  if (stop) problems.push(stop);
  const failed = failedRoles(run);
  if (failed.length) {
    problems.push({ problem: "failed_roles", text: `Reviewer role(s) failed in the running review: ${failed.join(", ")}.`, fix: `sbr_resume({ run_id: "${run.id}" })${ready ? "" : " after the repairs above"} puts them back to work.` });
    if (deep) notes.push("The dry run of sbr_resume also checks that every finding of a failed role is bound to its own ledger entry.");
  }
  problems.push(...goneProblems(run, alive, ready));
  if (deep && !legacy) notes.push("A finding that lost every row that names it is found only by the dry run of sbr_repair_findings, which looks at every stored record.");
  if (!alive && deep) notes.push("The session list could not be read, so sessions that are gone are not listed.");
  return { problems, notes };
}

export function toolRepairCheck(args: any, context: any): unknown {
  repairCaller(context, "check a run for repairs");
  const a = argsOf(args, ["run_id"]);
  const id = optString(a, "run_id", 80);
  const alive = sessionParents();
  if (id) {
    const run = runOf(id);
    const { problems, notes } = checkRun(run, alive, true);
    return {
      run_id: run.id,
      title: run.title,
      status: run.status,
      phase: run.phase,
      ok: !problems.length,
      problems,
      notes,
      next: problems.length ? "Fix them in this order, one at a time; each write tool starts with a dry run. Then check again." : "Nothing to repair.",
    };
  }
  const t0 = Date.now();
  const all = listRuns();
  const lines: { run_id: string; ok: boolean; line: string }[] = [];
  for (const run of all.slice(0, CHECK_LIMITS.runs)) {
    if (Date.now() - t0 > CHECK_LIMITS.ms) break;
    let ok = false;
    let line: string;
    try {
      const { problems } = checkRun(run, alive, false);
      ok = !problems.length;
      line = ok ? "nothing to repair" : `${problems[0].text}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ""}`;
    } catch (e) {
      line = `could not be checked: ${e instanceof Error ? e.message : String(e)}`;
    }
    lines.push({ run_id: run.id, ok, line: clip(`${run.title} (${run.status}): ${line}`, 400) });
  }
  return {
    runs: lines,
    total: all.length,
    not_checked: all.length - lines.length,
    next: "Call sbr_repair_check with a run_id for every problem of that run and the tool that fixes it.",
  };
}

// ── Registry and schemas ────────────────────────────────────────────────────

export const REPAIR_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_repair_check: toolRepairCheck,
  sbr_migrate: toolMigrate,
  sbr_restore_origin: toolRestoreOrigin,
  sbr_repair_findings: toolRepairFindings,
  sbr_resume: toolResume,
};

const TWO_CALLS =
  " Use it only when the owner asks. It takes two calls: the dry run (the default) writes nothing and answers " +
  "exactly what would change plus a confirm token; to apply, call again with the same arguments, dry_run: false " +
  "and that token. A token that no longer matches the run is refused: run the dry run again.";
const SUBAGENTS = NOT_RUN_SESSIONS + " So is a subagent of one.";

const RUN_ID = { type: "string", description: "Run id from sbr_list." };
const DRY_RUN = { type: "boolean", description: "Default true: report only, write nothing. false applies, and needs confirm." };
const CONFIRM = { type: "string", description: "The confirm token of the dry run (or, for sbr_migrate and sbr_repair_findings, of the last step)." };

export const REPAIR_TOOL_SCHEMAS = [
  {
    name: "sbr_repair_check",
    description:
      "List what is wrong with a storyboarding run in plain words, each with the tool that fixes it: old storage " +
      "layout or an unfinished or rolled-back migration, half-done writes, issue sweeps whose origin finding is " +
      "missing or bound to the wrong entry, failed roles, why the run is paused, failed or cancelled, the round cap, " +
      "and sessions that are gone. Without run_id: one short line per run. Strictly read-only." +
      SUBAGENTS,
    input_schema: {
      type: "object",
      properties: { run_id: { type: "string", description: "Optional: one run, in full. Default: every run, one line each." } },
      additionalProperties: false,
    },
  },
  {
    name: "sbr_migrate",
    description:
      "Migrate a run from the old storage layout, as Migrate on the Storyboards page does: backup, write, verify, and " +
      "roll back on a mismatch. Each applying call does one bounded step and answers done, progress and a NEW confirm " +
      "token; call again with that token until done is true. abort: true rolls a migration under way back the same way." +
      TWO_CALLS +
      SUBAGENTS,
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        dry_run: DRY_RUN,
        confirm: CONFIRM,
        abort: { type: "boolean", description: "Roll back the migration under way instead (default false)." },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_restore_origin",
    description:
      "Restore a reviewer's finding that was never saved although the issue sweep it opened was, as Restore finding on " +
      "the Storyboards page does: the finding comes back word for word from the sweep, with a ledger entry of its own, " +
      "backed up, verified, and rolled back on a mismatch. sbr_repair_check names the finding ids." +
      TWO_CALLS +
      SUBAGENTS,
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        finding_id: { type: "string", description: "The missing finding's id (fd…)." },
        dry_run: DRY_RUN,
        box: {
          type: "array",
          description: "Optional: the finding's rectangle on its pane, [x, y, w, h] in 0–1. Only if known from the reviewer's own call; never invent one.",
          items: { type: "number" },
          minItems: 4,
          maxItems: 4,
        },
        evidence: { type: "string", description: `Optional: the reviewer's evidence, word for word (max ${LIMITS.evidence} characters).` },
        source: { type: "string", description: "Optional: where the box and evidence were found, e.g. a session and its events (max 400 characters)." },
        confirm: CONFIRM,
      },
      required: ["run_id", "finding_id"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_repair_findings",
    description:
      "Repair EVERY finding, ledger entry and issue sweep a run lost, whatever its status (needs-owner and cancelled " +
      "too): what is stored without its index row gets the row back unchanged; a finding never saved whose own ledger " +
      "entry is there is bound to it; any other is restored from its issue sweep under a new id. Each repair is backed " +
      "up, verified, and rolled back on a mismatch. Box and evidence are not known for a recreated finding: they stay " +
      "empty and it says so. Each applying call does up to " + FINDINGS_STEP.items + " and answers done and a NEW confirm token; call again " +
      "with that token until done is true. It settles, waives and reopens nothing." +
      TWO_CALLS +
      SUBAGENTS,
    input_schema: {
      type: "object",
      properties: { run_id: RUN_ID, dry_run: DRY_RUN, confirm: CONFIRM },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_resume",
    description:
      "Resume a needs-owner, failed or cancelled run, or a reviewing run with a failed role, as Resume run on the " +
      "Storyboards page does: each unfinished session is sent only what it still owes. Refused until the run is " +
      "migrated and every repair is made. No finding changes status and the round cap is not raised, unless more_rounds " +
      "allows more fix rounds: each redraws or fixes every pane with open findings once, then reviews the changes." +
      TWO_CALLS +
      SUBAGENTS,
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        dry_run: DRY_RUN,
        note: { type: "string", description: `Optional: a note for the orchestrator, sent word for word as this session's, not the owner's (max ${RESUME_NOTE_MAX} characters).` },
        more_rounds: { type: "integer", minimum: 1, maximum: MORE_ROUNDS_MAX, description: `Optional: allow this many more fix rounds (1 to ${MORE_ROUNDS_MAX}). Also reopens a run that closed with open findings.` },
        trial_panes: { type: "array", items: { type: "integer", minimum: 0 }, minItems: 1, maxItems: TRIAL_MAX, description: `Optional, with more_rounds: work only these pane indexes (at most ${TRIAL_MAX}), then pause for the owner to look.` },
        only_panes: { type: "array", items: { type: "integer", minimum: 0 }, minItems: 1, maxItems: ONLY_MAX, description: `Optional, with more_rounds: 1: fix only these pane indexes (at most ${ONLY_MAX}), then the run has its last review of every pane and closes by itself. Nobody is waited for.` },
        finish: { type: "boolean", description: "Optional, without more_rounds: no more fixes. The run has its last review if anything changed since the last one, and closes by itself." },
        targets: { type: "boolean", description: "Optional, with more_rounds: before a pane is painted, the reviewers with findings on it and a scale reviewer agree on ONE target picture of what it must show, drawn by the plugin from the set plan. The run needs a set plan." },
        model: { type: "string", description: "Optional: start a fresh orchestrator on this model id." },
        confirm: CONFIRM,
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
];
