// Story decisions and the owner's input (docs/WRITER.md, Story Decisions). A run
// never waits for its owner: where the manuscript, the shot plan and the set
// plan give no answer, or contradict each other, a session of the run DECIDES,
// on the most plausible reading, and records the decision here. Everybody
// after it works by it, so the same question is not asked again every review.
// The page's Your input tab lists these with everything around the pane; the
// owner keeps one or overrules it, whenever they like. An overruled decision
// becomes the owner's, with a finding of theirs on each pane it names, which
// the next fix round works on.
//
//   guide/<run>:story  { n, items: StoryDecision[] }

import { exampleOp, type Example } from "./examples";
import { type FindingInput, activeReview, recordFinding } from "./flow";
import { noteTriaged } from "./fixdesk";
import { GUIDE, paneCamera, setMockOf } from "./guides";
import { commitWrites, getLedgerEntry, ledgerEntryPut, ledgerLite } from "./records";
import { sameSaid } from "./room";
import { callerOf } from "./sessionTools";
import { appendActivity, clearSessionIdle, clip, getDoc, getEnv, getPanes, getReview, getShotPlan, nowIso, putDoc, requireRun } from "./store";
import { type Review, type ReviewerRole, type Run, LIMITS, REVIEWER_ROLES, ROLE_INFO, isLive, roleName } from "./types";
import { argsOf, paneArg, reqString, str } from "./validate";

export const STORY_LIMITS = { question: 300, answer: 400, why: 400, panes: 12, options: 4, option: 200, kept: 200, said: 500 } as const;

export interface StoryDecision {
  id: string;
  question: string;
  answer: string;
  why: string;
  /// Other answers it could have had.
  options: string[];
  panes: number[];
  /// Whose subject it is: the owner's finding is filed under it.
  about: ReviewerRole;
  /// A role of the run, or `owner` for a note the owner added.
  by: string;
  by_session: string;
  at: string;
  /// The owner's word on it: kept as it is, or their own answer.
  owner: { kept: boolean; answer: string; said: string; at: string; findings: string[] } | null;
}

interface StoryDoc {
  n: number;
  items: StoryDecision[];
}

function load(runId: string): StoryDoc {
  const v = getDoc(GUIDE, `${runId}:story`);
  return v && typeof v === "object" && Array.isArray(v.items) ? (v as StoryDoc) : { n: 0, items: [] };
}

function save(runId: string, doc: StoryDoc): void {
  putDoc(GUIDE, `${runId}:story`, { n: doc.n, items: doc.items.slice(-STORY_LIMITS.kept) });
}

export function storyDecisions(runId: string): StoryDecision[] {
  return load(runId).items;
}

/// What holds now: the owner's answer when they gave one.
export const holds = (d: StoryDecision): string => (d.owner && !d.owner.kept ? d.owner.answer : d.answer);

/// The decisions that touch these panes, for a brief: one line each.
export function storyLines(run: Run, panes: number[], max = 8): string[] {
  const at = new Set(panes);
  const all = storyDecisions(run.id);
  const mine = all.filter((d) => d.panes.some((p) => at.has(p)));
  const by = replacedBy(all);
  if (!mine.length) return [];
  return [
    "STORY DECISIONS that hold here. The sources did not answer these; they are settled, so work by them and do not file or argue them again. Where the words of a shot row, a point or an earlier decision say otherwise, the LATER decision holds:",
    ...mine.slice(-max).map((d) => `- ${d.id} (panes ${d.panes.join(", ")}): ${d.question} → ${holds(d)}${d.owner && !d.owner.kept ? " [FINAL]" : by.has(d.id) ? ` [REPLACED by ${by.get(d.id)} wherever the two differ]` : ""}`),
  ];
}

/// Decisions a later one says it replaces ("Replaces SD-14 to SD-16 and the hand
/// clauses of SD-13"): a painter read two opposite texts side by side (1.25.4).
export function replacedBy(all: Pick<StoryDecision, "id" | "answer" | "owner">[]): Map<string, string> {
  const out = new Map<string, string>();
  const num = (id: string) => Number(id.replace(/\D+/g, ""));
  for (const d of all) {
    const said = /\b(?:replaces|supersedes)\b([^.]*)/i.exec(holds(d as StoryDecision))?.[1] ?? "";
    for (const m of said.matchAll(/SD-(\d+)(?:\s*(?:to|–|-)\s*(?:SD-)?(\d+))?/g)) {
      const from = Number(m[1]);
      const to = Math.min(Number(m[2] ?? m[1]), from + 40);
      for (let n = from; n <= to; n++) if (n < num(d.id)) out.set(`SD-${n}`, d.id);
    }
  }
  return out;
}

/// The standing rule every deciding session gets (prompt.ts).
export const STORY_LINES: string[] = [
  "- STORY DECISIONS: when the manuscript, the shot plan and the set plan do not answer something a drawing needs (which way a chair",
  "  faces, how a door opens, what somebody holds), or contradict each other, nobody waits: decide it on the most plausible reading of",
  "  the story and the panes around it, and record it with sbr_story_decision({ question, answer, why, panes, options? }). It then holds",
  "  for every session of the run. Look for one before you file or decide: a decision that is listed for a pane is not a finding.",
  "  When a pane has to be DRAWN differently because of it, name that pane in redraw: [pane]; it gets a finding, and so a new image.",
];

function paneList(a: Record<string, any>, count: number): number[] {
  if (!Array.isArray(a.panes) || !a.panes.length || a.panes.length > STORY_LIMITS.panes) throw new Error(`panes is required: 1 to ${STORY_LIMITS.panes} pane indexes the decision is about`);
  const out = (a.panes as unknown[]).map((p) => {
    if (typeof p !== "number" || !Number.isInteger(p) || p < 0 || p >= count) throw new Error(`panes must be pane indexes from 0 to ${count - 1}`);
    return p;
  });
  return [...new Set(out)].sort((x, y) => x - y);
}

export function toolStoryDecision(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "question", "answer", "why", "panes", "options", "about", "redraw"]);
  const { sid, entry } = callerOf(context);
  if (!entry || entry.role === "cold_read" || entry.role === "guide") throw new Error("only a session that works in a storyboarding run records a story decision");
  const run = requireRun(entry.run_id);
  const question = reqString(a, "question", STORY_LIMITS.question);
  const answer = reqString(a, "answer", STORY_LIMITS.answer);
  const why = reqString(a, "why", STORY_LIMITS.why);
  const panes = paneList(a, Math.max(1, run.pane_count));
  const options = Array.isArray(a.options) ? (a.options as unknown[]).map(str).filter(Boolean).slice(0, STORY_LIMITS.options).map((o) => clip(o, STORY_LIMITS.option)) : [];
  const given = str(a.about);
  if (given && !(REVIEWER_ROLES as readonly string[]).includes(given)) throw new Error(`about must be one of ${REVIEWER_ROLES.join(", ")}`);
  const about = (given || ((REVIEWER_ROLES as readonly string[]).includes(entry.role) ? entry.role : "environment")) as ReviewerRole;
  const redraw = a.redraw === undefined || a.redraw === null || (Array.isArray(a.redraw) && !a.redraw.length) ? [] : paneList({ panes: a.redraw }, Math.max(1, run.pane_count));
  const outside = redraw.find((p) => !panes.includes(p));
  if (outside !== undefined) throw new Error(`redraw names panes the decision is about: ${outside} is not in panes (${panes.join(", ")})`);
  const doc = load(run.id);
  const same = doc.items.find((d) => sameSaid(d.question, question) && d.panes.some((p) => panes.includes(p)));
  clearSessionIdle(sid);
  if (same?.owner && !same.owner.kept) {
    return { id: same.id, recorded: false, holds: holds(same), next: "This was decided for good already: work by what `holds` says." };
  }
  if (same) {
    // The arbiter's word replaces anybody's in the run, its own earlier one too
    // (1.19.5: a decision that turns out to have no route, such as an extra pane,
    // must be replaceable); otherwise the first one stands.
    // Anybody may still ask for the drawings it changes: a decision recorded
    // without redraw left its pane without a ticket (1.20.2).
    if (entry.role !== "arbiter") return { id: same.id, recorded: false, holds: holds(same), ...fileRedraws(run.id, same, redraw.filter((p) => same.panes.includes(p))), next: "This question is decided already: work by what `holds` says." };
    Object.assign(same, { answer, why, options, panes: [...new Set([...same.panes, ...panes])].sort((x, y) => x - y).slice(0, STORY_LIMITS.panes), by: "arbiter", by_session: sid, at: nowIso(), owner: null });
    save(run.id, doc);
    appendActivity(run.id, clip(`Story decision ${same.id} changed by the arbiter: ${question} → ${answer}`, LIMITS.activityLine), "info");
    return { id: same.id, recorded: true, holds: answer, ...fileRedraws(run.id, same, redraw), next: "Recorded: it holds for every session of the run from now on." };
  }
  doc.n++;
  const d: StoryDecision = { id: `SD-${doc.n}`, question, answer, why, options, panes, about, by: entry.role, by_session: sid, at: nowIso(), owner: null };
  doc.items.push(d);
  save(run.id, doc);
  appendActivity(run.id, clip(`Story decision ${d.id} by ${roleName(entry.role)}: ${question} → ${answer}`, LIMITS.activityLine), "info");
  return { id: d.id, recorded: true, holds: answer, ...fileRedraws(run.id, d, redraw), next: "Recorded: it holds for every session of the run from now on. Go on with your work by it." };
}

/// A finding on each pane that has to be drawn differently: a decision that
/// moved something to another pane left that pane without an entry, and so
/// without a ticket (the live run's SD-17).
function fileRedraws(runId: string, d: StoryDecision, panes: number[]): Record<string, unknown> {
  const findings: string[] = [];
  for (const pane of panes) {
    // Asked for once: the same decision on the same pane is not filed again.
    const text = clip(`Story decision ${d.id}: ${d.answer}`, LIMITS.message);
    if (ledgerLite(runId).some((e) => e.pane === pane && e.message === text)) continue;
    const run = requireRun(runId);
    const review = filingReview(run);
    if (!review) break;
    const input: FindingInput = { role: d.about, pane, severity: "MAJOR", message: text, evidence: clip(`${d.question} ${d.why}`, LIMITS.evidence), fix: clip(d.answer, LIMITS.fix), box: null, decision: true };
    const ex: Example = { kind: "words", pane, note: "what was decided", sha: getPanes(run.id, run.sb_rev)[pane]?.image ?? null, env_rev: Number(run.env_rev) || 0, words: clip(d.answer, LIMITS.fix), by_session: "", at: nowIso() };
    const f = recordFinding(run, review, input, (x) => [exampleOp(run.id, x.ledger_id, ex)]);
    noteTriaged(requireRun(run.id), f.ledger_id);
    findings.push(f.ledger_id);
  }
  return findings.length ? { findings } : {};
}

/// A small flaw an accepted image has although it fixes all it was asked
/// (arbiter.ts): a finding of its own, so that the pane gets another image.
export function fileFlaw(runId: string, pane: number, text: string): string | null {
  const run = requireRun(runId);
  const review = filingReview(run);
  if (!review) return null;
  const words = clip(text, LIMITS.fix);
  const input: FindingInput = { role: "environment", pane, severity: "MINOR", message: clip(`Lost or added when the pane was repainted: ${text}`, LIMITS.message), evidence: "The pane before and after, compared when the new image was accepted", fix: clip(`Put this right and change nothing else: ${text}`, LIMITS.fix), box: null, decision: true };
  const ex: Example = { kind: "words", pane, note: "what has to be put right", sha: getPanes(run.id, run.sb_rev)[pane]?.image ?? null, env_rev: Number(run.env_rev) || 0, words, by_session: "", at: nowIso() };
  const f = recordFinding(run, review, input, (x) => [exampleOp(run.id, x.ledger_id, ex)]);
  noteTriaged(requireRun(run.id), f.ledger_id);
  return f.ledger_id;
}

// ── The owner's side ────────────────────────────────────────────────────────

/// The newest review that has run, which an owner's finding is filed in.
function filingReview(run: Run): Review | null {
  const now = activeReview(run);
  if (now && now.sb_rev > 0) return now;
  for (const id of [...(run.review_ids ?? [])].reverse()) {
    const r = getReview(run.id, id);
    if (r && r.sb_rev > 0) return r;
  }
  return null;
}

/// The owner's word as a finding of theirs on one pane. Null before any review.
function ownerFinding(run: Run, pane: number, role: ReviewerRole, message: string, fix: string, said: string): string | null {
  const review = filingReview(run);
  if (!review) return null;
  const input: FindingInput = { role, pane, severity: "MAJOR", message: clip(message, LIMITS.message), evidence: clip(`The owner: “${said}”`, LIMITS.evidence), fix: clip(fix, LIMITS.fix), box: null, owner: true };
  const ex: Example = { kind: "words", pane, note: "the owner's decision", sha: getPanes(run.id, run.sb_rev)[pane]?.image ?? null, env_rev: Number(run.env_rev) || 0, words: clip(fix, LIMITS.fix), by_session: "", at: nowIso() };
  const f = recordFinding(run, review, input, (x) => [exampleOp(run.id, x.ledger_id, ex)]);
  const e = getLedgerEntry(run.id, f.ledger_id)!;
  e.note = clip(`Decided by the owner: “${said}”`, LIMITS.note);
  commitWrites(run.id, `owner decision ${e.id}`, [ledgerEntryPut(run.id, e)]);
  noteTriaged(requireRun(run.id), e.id);
  return e.id;
}

const WHEN = (run: Run) => (isLive(run) ? "It is worked on in the next fix round, if the run has one left." : "The run is not working now: it is worked on when the run is resumed with more fix rounds.");

/// `POST input/answer`: keep a decision, or put the owner's answer in its place.
export function answerRoute(body: unknown, by: string): Record<string, unknown> {
  const a = argsOf(body, ["id", "item", "keep", "answer"]);
  const run = requireRun(a.id);
  const doc = load(run.id);
  const d = doc.items.find((x) => x.id === str(a.item));
  if (!d) throw new Error(`${str(a.item) || "item"} is not a story decision of this run`);
  if (a.keep === true) {
    d.owner = { kept: true, answer: d.answer, said: "", at: nowIso(), findings: [] };
    save(run.id, doc);
    return { item: d.id, kept: true, holds: d.answer };
  }
  const answer = reqString(a, "answer", STORY_LIMITS.answer);
  if (d.owner && !d.owner.kept && d.owner.answer === answer) return { item: d.id, kept: false, holds: answer, findings: d.owner.findings, next: "That is your answer already." };
  const findings: string[] = [];
  for (const pane of d.panes) {
    const id = ownerFinding(requireRun(run.id), pane, d.about, `Story decision ${d.id}, by the owner: ${d.question} → ${answer}`, answer, answer);
    if (id) findings.push(id);
  }
  const fresh = load(run.id);
  const now = fresh.items.find((x) => x.id === d.id)!;
  now.owner = { kept: false, answer, said: answer, at: nowIso(), findings };
  save(run.id, fresh);
  appendActivity(run.id, clip(`${by.startsWith("user") ? "The owner" : by} decided ${d.id}: ${d.question} → ${answer}`, LIMITS.activityLine), "finding");
  return { item: d.id, kept: false, holds: answer, findings, next: `Saved. ${findings.length} pane${findings.length === 1 ? "" : "s"} got your finding. ${WHEN(requireRun(run.id))}` };
}

/// `POST input/add`: something the owner saw themselves, on one pane.
export function addRoute(body: unknown, by: string): Record<string, unknown> {
  const a = argsOf(body, ["id", "pane", "about", "text"]);
  const run = requireRun(a.id);
  const pane = paneArg(a, "pane", Math.max(1, run.pane_count));
  const text = reqString(a, "text", STORY_LIMITS.answer);
  const about = str(a.about) || "environment";
  if (!(REVIEWER_ROLES as readonly string[]).includes(about)) throw new Error(`about must be one of ${REVIEWER_ROLES.join(", ")}`);
  const id = ownerFinding(run, pane, about as ReviewerRole, `The owner: ${text}`, text, text);
  if (!id) throw new Error("this run has not been reviewed yet; your note can be added once its first review has started");
  const doc = load(run.id);
  doc.n++;
  const label = getPanes(run.id, run.sb_rev)[pane]?.label ?? `pane ${pane}`;
  const d: StoryDecision = { id: `SD-${doc.n}`, question: `Your note on ${label}`, answer: text, why: "", options: [], panes: [pane], about: about as ReviewerRole, by: "owner", by_session: "", at: nowIso(), owner: { kept: false, answer: text, said: text, at: nowIso(), findings: [id] } };
  doc.items.push(d);
  save(run.id, doc);
  appendActivity(run.id, clip(`${by.startsWith("user") ? "The owner" : by} noted on ${label}: ${text} (${id})`, LIMITS.activityLine), "finding");
  return { item: d.id, finding: id, next: `Saved as your finding ${id}. ${WHEN(requireRun(run.id))}` };
}

/// Everything around one pane of a decision: the pane, the ones before and
/// after, its row of the shot plan and whether the set plan can show it.
function contextOf(run: Run, pane: number): Record<string, unknown> {
  const panes = getPanes(run.id, run.sb_rev);
  const p = panes[pane];
  if (!p) throw new Error(`run ${run.id} has no pane ${pane}`);
  const one = (i: number) => ({ pane: i, label: panes[i].label, sha: panes[i].image ?? null });
  const row = getShotPlan(run.id, Number(run.shot_plan_rev) || 0)?.find((x) => x.id === p.label) ?? null;
  const env = Number(run.env_rev) > 0 ? getEnv(run.id, Number(run.env_rev)) : null;
  const room = row?.room_id ? (env?.rooms.find((r) => r.id === row.room_id)?.name ?? row.room_id) : null;
  return {
    ...one(pane),
    before: [pane - 3, pane - 2, pane - 1].filter((i) => i >= 0).map(one),
    after: [pane + 1].filter((i) => i < panes.length).map(one),
    row: row ? { beat: row.beat ?? "", action: row.action ?? "", shot: row.shot ?? "", room, dialogue: (Array.isArray(row.dialogue) ? row.dialogue : []).map((l: any) => ({ speaker: str(l?.speaker), line: str(l?.line) })) } : null,
    has_set: !!paneCamera(run, pane),
  };
}

/// `GET input`: the list, or (`item` and `pane`) what is around one pane of one.
export function inputRoute(id: string, item: string | undefined, pane: string | undefined): Record<string, unknown> {
  const run = requireRun(id);
  if (pane !== undefined && pane !== "") {
    const n = Number(pane);
    if (!Number.isInteger(n) || n < 0) throw new Error("pane must be a pane index");
    return contextOf(run, n);
  }
  const panes = getPanes(run.id, run.sb_rev);
  const items = [...storyDecisions(run.id)].reverse().map((d) => ({
    id: d.id,
    question: d.question,
    answer: d.answer,
    why: d.why,
    options: d.options,
    panes: d.panes.map((p) => ({ pane: p, label: panes[p]?.label ?? `pane ${p}` })),
    by: d.by === "owner" ? "You" : roleName(d.by),
    at: d.at,
    status: d.by === "owner" ? "yours" : !d.owner ? "open" : d.owner.kept ? "kept" : "overruled",
    yours: d.owner && !d.owner.kept ? d.owner.answer : null,
    answered_at: d.owner?.at ?? null,
    findings: d.owner?.findings ?? [],
  }));
  return {
    run_id: run.id,
    live: isLive(run),
    open: items.filter((x) => x.status === "open").length,
    items,
    panes: panes.map((p, i) => ({ pane: i, label: p.label })),
    roles: REVIEWER_ROLES.filter((r) => r !== "cold_read").map((r) => ({ id: r, name: ROLE_INFO[r].name })),
    ...(str(item) ? { item: str(item) } : {}),
  };
}

/// The set around a pane as a picture, for the page (history.ts `guideRoute`).
export function setPicture(run: Run, pane: number): { base64: string; note: string } {
  const m = setMockOf(run, pane, Number(run.env_rev) || 0);
  return { base64: m.canvas.png(), note: "The set plan as this pane's camera sees it." };
}

// ── Registry ────────────────────────────────────────────────────────────────

export const STORY_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_story_decision: toolStoryDecision,
};

export const STORY_TOOL_SCHEMAS = [
  {
    name: "sbr_story_decision",
    description:
      "Record a STORY DECISION: something a drawing needs that the manuscript, the shot plan and the set plan do not answer, or answer two ways. The run does not wait for anybody: " +
      "decide it on the most plausible reading, say why, and name the panes. It then holds for every session of the run, and is shown with those panes so it can be overruled later. " +
      "A question that is decided already answers what holds instead.",
    input_schema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "The run (optional inside a run's own session)." },
        question: { type: "string", description: `What was open, as one question (max ${STORY_LIMITS.question} characters).` },
        answer: { type: "string", description: `What holds from now on (max ${STORY_LIMITS.answer} characters).` },
        why: { type: "string", description: `What in the story or the panes makes this the most plausible answer (max ${STORY_LIMITS.why} characters).` },
        panes: { type: "array", items: { type: "integer", minimum: 0 }, minItems: 1, maxItems: STORY_LIMITS.panes, description: "The pane indexes it is about." },
        options: { type: "array", items: { type: "string" }, maxItems: STORY_LIMITS.options, description: "The other answers it could have had." },
        redraw: { type: "array", items: { type: "integer", minimum: 0 }, maxItems: STORY_LIMITS.panes, description: "Of panes, those whose DRAWING has to change because of it: each gets a finding, and so a new image in the next fix round." },
        about: { type: "string", enum: [...REVIEWER_ROLES], description: "Whose subject it is (default: your own role, else environment)." },
      },
      required: ["question", "answer", "why", "panes"],
      additionalProperties: false,
    },
  },
];

