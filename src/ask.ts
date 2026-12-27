// The storyboard guide (docs/WRITER.md, Asking About a Pane): a chat the owner
// opens from the page to ask why an image is the way it is. It reads the run,
// explains, and, when the owner says so, reports what they saw as a finding of
// theirs. It has no part in the run: it is never nudged, counted or asked for
// an answer, it works on a closed run too, and it decides nothing.
//
//   guide/<run>:ask  { session_id, at }

import { type FindingInput, activeReview, recordFinding } from "./flow";
import { exampleArg, exampleLines, exampleOp, toolExample } from "./examples";
import { EXAMPLE_SCHEMA } from "./exampleSchema";
import { noteTriaged } from "./fixdesk";
import { GUIDE } from "./guides";
import { toolHistory } from "./history";
import { orchestrateCreateSession, orchestrateSend } from "./host";
import { commitWrites, getLedgerEntry, ledgerEntryPut } from "./records";
import { callerOf } from "./sessionTools";
import { appendActivity, clip, getDoc, getPanes, getReview, nowIso, putDoc, putSessionIndex, requireRun } from "./store";
import { type Review, type Run, LIMITS, REVIEWER_ROLES, SEVERITIES, isLive } from "./types";
import { argsOf, boxArg, optString, paneArg, reqEnum, reqString } from "./validate";

export function askPrompt(run: Run): string {
  return [
    `You are the storyboard guide of "${run.title}" (storyboarding run ${run.id}). The OWNER of the storyboard talks to you in this chat.`,
    "They look at the drawings and ask why one is the way it is, why something was not fixed, or what was tried. You find out and tell them.",
    "",
    "HOW TO FIND OUT, always before you answer:",
    `- sbr_history({ run_id: "${run.id}", pane }) lists every version of a pane (pane is 0-based; the label is in the answer): who accepted or rejected it, why, what was asked,`,
    "  and all findings on it. With version: n it shows that image; picture: \"expected\" what it was compared with; picture: \"given\" the file the artist painted over.",
    "- LOOK at the images you talk about. Say what you see yourself, also when it contradicts what the arbiter or a reviewer wrote.",
    "- sbr_target({ pane }) is the target picture of a pane: what the reviewers agreed its next image must show, every version of it, who changed what and why, and who agreed.",
    "- sbr_example({ ledger_id }) is the example picture of a finding; sbr_room_read({ channel: \"SB-F…\" }) its discussion; sbr_thread_get the threads;",
    "  sbr_set_mock({ pane }) what the set plan has now; sbr_look_get the costumes; sbr_get the state of the run; sbr_pane_image({ pane }) the current drawing.",
    "- What a reviewer or the artist was thinking may be in its own chat: find_session for the run's title, then read_session. Read only what you need.",
    "- Nobody reported it? Say so plainly, and look for the reason: what was the expected picture, what did the reviewers of that pane write?",
    "",
    "HOW TO ANSWER:",
    "- The answer first, in one or two plain sentences, then the evidence in a few short points. No internal words: say \"the reviewer for anatomy\", \"version 3\", \"the set plan\".",
    "- Never guess. What you could not find out, say so. Name a mistake of the process as a mistake.",
    "- You cannot change the storyboard, start or stop the run, or settle a finding, and you never claim to have.",
    "",
    "REPORTING. When the owner sees something wrong that is not an open finding, offer to report it. Only after they said yes, call",
    `sbr_owner_finding({ run_id: "${run.id}", pane, about, severity, message, fix, example, owner_said }) with their own words in owner_said. The artist gets the example picture with it.`,
    "Tell them what was recorded, and when it will be worked on, as the answer says.",
    "",
    `The folder of the run is .storyboards/${run.id}/. Do not write files there.`,
  ].join("\n");
}

function askDoc(runId: string): { session_id: string; at: string } | null {
  const v = getDoc(GUIDE, `${runId}:ask`);
  return v && typeof v.session_id === "string" ? v : null;
}

/// `POST /ask`: the run's guide chat, with the owner's question when there is one.
export function askRoute(body: unknown, by: string): Record<string, unknown> {
  const a = argsOf(body, ["id", "pane", "question", "fresh"]);
  const run = requireRun(a.id);
  const panes = getPanes(run.id, run.sb_rev);
  const at = a.pane === undefined || a.pane === null ? null : paneArg(a, "pane", panes.length);
  const asked = optString(a, "question", LIMITS.note);
  const label = at === null ? "" : panes[at].label;
  const text =
    at === null
      ? asked
      : `About pane ${label} (index ${at}): ${asked || "why does it look the way it does? Tell me briefly how it got here, and what is still wrong with it."}`;
  const old = a.fresh === true ? null : askDoc(run.id);
  if (old) {
    try {
      if (text) orchestrateSend(old.session_id, text);
      return { session_id: old.session_id, created: false };
    } catch (_e) {
      // that chat is gone: a new one
    }
  }
  const sid = orchestrateCreateSession({ folder_id: run.folder_id, name: clip(`Storyboard guide: ${run.title}`, 200), model: run.model, system_prompt: askPrompt(run) });
  putSessionIndex(sid, { run_id: run.id, review_id: null, role: "guide" });
  putDoc(GUIDE, `${run.id}:ask`, { session_id: sid, at: nowIso() });
  if (text) orchestrateSend(sid, text);
  appendActivity(run.id, `${by.startsWith("user") ? "The owner" : by} opened the storyboard guide`, "info");
  return { session_id: sid, created: true };
}

/// The run a reading tool is about: the caller's own, or the one it names.
export function readerRun(a: Record<string, any>, context: any): { run: Run; role: string | null } {
  const { entry } = callerOf(context);
  const named = optString(a, "run_id", 80);
  if (entry && named && named !== entry.run_id) throw new Error(`this session belongs to run ${entry.run_id}, not to ${named}`);
  return { run: requireRun(entry?.run_id ?? reqString(a, "run_id", 80)), role: entry?.role ?? null };
}

/// The newest review that has run, which an owner's finding is filed in.
function filingReview(run: Run): Review {
  const now = activeReview(run);
  if (now && now.sb_rev > 0) return now;
  for (const id of [...(run.review_ids ?? [])].reverse()) {
    const r = getReview(run.id, id);
    if (r && r.sb_rev > 0) return r;
  }
  throw new Error("this run has not been reviewed yet; the owner can use Record change on the page");
}

export function toolOwnerFinding(args: any, context: any): unknown {
  const a = argsOf(args, ["run_id", "pane", "about", "severity", "message", "fix", "box", "example", "owner_said"]);
  const { sid, entry } = callerOf(context);
  if (entry?.role !== "guide") throw new Error("only the storyboard guide the owner opened from the page can report for them");
  const { run } = readerRun(a, context);
  const said = reqString(a, "owner_said", 500);
  const role = reqEnum(a, "about", REVIEWER_ROLES);
  const pane = paneArg(a, "pane", run.pane_count);
  const review = filingReview(run);
  const input: FindingInput = {
    role,
    pane,
    severity: reqEnum(a, "severity", SEVERITIES),
    message: reqString(a, "message", LIMITS.message),
    evidence: clip(`The owner: “${said}”`, LIMITS.evidence),
    fix: reqString(a, "fix", LIMITS.fix),
    box: boxArg(a, "box"),
    owner: true,
  };
  const ex = exampleArg(run, role, pane, run.sb_rev, a.example, sid, true);
  const f = recordFinding(run, review, input, (x) => (ex ? [exampleOp(run.id, x.ledger_id, ex)] : []));
  const e = getLedgerEntry(run.id, f.ledger_id)!;
  e.note = clip(`Reported by the owner: “${said}”`, LIMITS.note);
  commitWrites(run.id, `owner finding ${e.id}`, [ledgerEntryPut(run.id, e)]);
  // The owner's word needs no triage.
  noteTriaged(requireRun(run.id), e.id);
  appendActivity(run.id, clip(`The owner reported on ${getPanes(run.id, run.sb_rev)[pane]?.label}: ${input.message} (${e.id})`, LIMITS.activityLine), "finding");
  const now = requireRun(run.id);
  return {
    ledger_id: e.id,
    pane,
    severity: e.severity,
    example: exampleLines(now, [{ ledger_id: e.id }]).length > 0,
    next: isLive(now)
      ? "Recorded as the owner's finding. It is fixed in the next fix round, if the run has one left; the owner can allow more when it closes."
      : "Recorded as the owner's finding. The run is not working now: it is fixed when the owner resumes the run with more fix rounds (Resume run on the page).",
  };
}

export const ASK_TOOLS: Record<string, (args: any, context: any) => unknown> = {
  sbr_example: (args, context) => toolExample(args, context, readerRun),
  sbr_history: (args, context) => toolHistory(args, context, readerRun),
  sbr_owner_finding: toolOwnerFinding,
};

const RUN_ID = { type: "string", description: "The run (optional inside a run's own session)." };

export const ASK_TOOL_SCHEMAS = [
  {
    name: "sbr_example",
    description:
      "See the example picture of a finding: how the pane SHOULD look, as its reviewer gave it. The set plan as the pane's camera sees it, the right pose as a mannequin, " +
      "or a marked part of a picture that has it right. Reads only; it never makes a session part of a run.",
    input_schema: { type: "object", properties: { run_id: RUN_ID, ledger_id: { type: "string", description: "The finding, SB-Fnnn." } }, required: ["ledger_id"], additionalProperties: false },
  },
  {
    name: "sbr_history",
    description:
      "The history of one pane: every image it had and every one that was tried, who accepted or rejected each and why, what each was asked to fix, and the findings on it. " +
      "With version, that image; with picture, what it was compared with (expected) or the file the artist painted over (given). Reads only.",
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        pane: { type: "integer", minimum: 0, description: "Pane index, 0-based." },
        version: { type: "integer", minimum: 1, description: "Show this version's picture (n in the list)." },
        picture: { type: "string", enum: ["image", "expected", "given"], description: "With version: which picture (default image)." },
      },
      required: ["pane"],
      additionalProperties: false,
    },
  },
  {
    name: "sbr_owner_finding",
    description:
      "Report, for the owner, something they saw in a pane: an open finding of theirs that the next fix round works on. Only the storyboard guide the owner opened from the page may call it, " +
      "and only after the owner said yes in the chat; owner_said carries their words.",
    input_schema: {
      type: "object",
      properties: {
        run_id: RUN_ID,
        pane: { type: "integer", minimum: 0, description: "Pane index, 0-based." },
        about: { type: "string", enum: [...REVIEWER_ROLES], description: "Which reviewer's subject it is: anatomy for bodies and hands, environment for the set, character for looks, and so on." },
        severity: { type: "string", enum: [...SEVERITIES], description: "MAJOR when it must change, MINOR when it should." },
        message: { type: "string", description: `What is wrong, in one or two sentences (max ${LIMITS.message} characters).` },
        fix: { type: "string", description: `What the drawing has to show instead (max ${LIMITS.fix} characters).` },
        box: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4, description: "Where on the pane, [x, y, w, h] in 0–1 coordinates." },
        example: EXAMPLE_SCHEMA,
        owner_said: { type: "string", description: "The owner's own words, max 500 characters." },
      },
      required: ["pane", "about", "severity", "message", "fix", "example", "owner_said"],
      additionalProperties: false,
    },
  },
];
