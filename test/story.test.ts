// Story decisions and the owner's input (src/story.ts; docs/WRITER.md, Story
// Decisions): the run decides what the sources leave open and goes on; the
// owner keeps or overrules a decision whenever they like, with the pane and
// what is around it in view.

import { describe, expect, it } from "vitest";
import { ledgerLite } from "../src/records";
import { getReview, putReview } from "../src/store";
import { replacedBy, storyLines } from "../src/story";
import { BOX, ORC, USER, err, get, ok, post, reviewAs, run, seedAuto } from "./autoSeed";

const CHAIR = { question: "Which way does the command chair face?", answer: "Toward the console.", why: "S4-06 shows the seat back toward the hatch.", panes: [3, 4], options: ["Toward the hatch."] };

describe("a decision that replaces others", () => {
  it("names them, single ones and ranges, earlier ones only", () => {
    const d = (id: string, answer: string) => ({ id, answer, owner: null }) as any;
    const by = replacedBy([d("SD-13", "Left."), d("SD-15", "Left again."), d("SD-36", "Right on the pull. Replaces SD-14 to SD-16 and hand clauses of SD-13, SD-28 to SD-32 and shot rows. See SD-3."), d("SD-37", "As SD-36.")]);
    expect([...by.keys()]).toEqual(["SD-14", "SD-15", "SD-16", "SD-13", "SD-28", "SD-29", "SD-30", "SD-31", "SD-32"]);
    expect(by.get("SD-13")).toBe("SD-36");
  });
});

describe("a story decision", () => {
  it("is recorded by a session of the run, holds for the others, and is not asked twice", () => {
    const s = seedAuto({ roles: ["anatomy", "environment"] });
    expect(err("sbr_story_decision", { run_id: s.runId, ...CHAIR }, USER)).toContain("only a session that works in a storyboarding run");
    expect(err("sbr_story_decision", { ...CHAIR, panes: [99] }, ORC)).toContain("pane indexes from 0 to 6");
    expect(ok("sbr_story_decision", CHAIR, ORC)).toMatchObject({ id: "SD-1", recorded: true, holds: "Toward the console." });
    // The same question in other words, on one of its panes.
    expect(ok("sbr_story_decision", { ...CHAIR, question: "Which way does the command chair face in S4-05?", answer: "Toward the hatch.", panes: [4] }, ORC)).toMatchObject({ id: "SD-1", recorded: false, holds: "Toward the console." });
    // A reviewer is told, and so is anybody who looks at those panes.
    const brief = ok("sbr_brief", { review_id: s.reviewId, role: "environment" }, { sessionId: "r-e" });
    expect(brief.story_decisions).toEqual([expect.stringContaining("STORY DECISIONS that hold here"), "- SD-1 (panes 3, 4): Which way does the command chair face? → Toward the console."]);
    expect(brief.instructions).toContain("sbr_story_decision({ question, answer, why, panes, options? })");
    expect(storyLines(run(s.runId), [0])).toEqual([]);
    // Only the arbiter replaces a decision of the run, its own earlier one too.
    expect(err("sbr_story_decision", { run_id: s.runId, ...CHAIR }, { sessionId: "nobody" })).toContain("only a session that works");
    expect(ok("sbr_brief", { review_id: s.reviewId, role: "anatomy" }, { sessionId: "r-a" }).story_decisions).toHaveLength(2);
  });
});

describe("a pane a story decision names", () => {
  it("can be reported on from a review that does not have it in scope, and no other pane can", () => {
    // The live run's SD-17: the roll was moved to pane 2, which no review had in scope.
    const s = seedAuto({ roles: ["coverage", "cold_read"] });
    const me = { sessionId: "r-c" };
    ok("sbr_brief", { review_id: s.reviewId, role: "coverage" }, me);
    ok("sbr_brief", { review_id: s.reviewId, role: "cold_read" }, { sessionId: "r-r" });
    putReview({ ...getReview(s.runId, s.reviewId)!, scope: [0, 1] });
    const f = { pane: 4, severity: "MAJOR", message: "The chair faces the hatch.", fix: "Turn it to the console.", example: { kind: "words", note: "as decided", words: "The chair faces the console." } };
    expect(err("sbr_finding", f, me)).toContain("pane 4 is not in");
    ok("sbr_story_decision", CHAIR, ORC);
    expect(err("sbr_finding", { ...f, pane: 5 }, me)).toContain("pane 5 is not in");
    expect(err("sbr_finding", { ...f, example: undefined }, { sessionId: "r-r" })).toContain("pane 4 is not in");
    ok("sbr_finding", f, me);
    expect(ledgerLite(s.runId).filter((e) => e.pane === 4)).toMatchObject([{ role: "coverage", status: "open" }]);
  });
});

describe("a decision recorded without a redraw", () => {
  it("can still be given one by any session of the run, once", () => {
    const s = seedAuto({ roles: ["coverage"] });
    ok("sbr_story_decision", CHAIR, ORC);
    const again = ok("sbr_story_decision", { ...CHAIR, redraw: [4] }, ORC);
    expect(again).toMatchObject({ id: "SD-1", recorded: false, findings: [expect.stringMatching(/^SB-F/)] });
    expect(ledgerLite(s.runId)).toMatchObject([{ pane: 4, status: "open", message: "Story decision SD-1: Toward the console." }]);
    expect(ok("sbr_story_decision", { ...CHAIR, redraw: [4] }, ORC).findings).toBeUndefined();
    expect(ledgerLite(s.runId)).toHaveLength(1);
  });
});

describe("the owner's input", () => {
  it("lists what was decided without them, with the pane and what is around it", () => {
    const s = seedAuto({ roles: ["anatomy", "environment"] });
    expect(get("/input", `id=${s.runId}`)).toMatchObject({ open: 0, items: [], panes: expect.arrayContaining([{ pane: 3, label: "S4-04" }]) });
    ok("sbr_story_decision", CHAIR, ORC);
    const list = get("/input", `id=${s.runId}`);
    expect(list).toMatchObject({ open: 1, live: true, items: [{ id: "SD-1", status: "open", by: "Orchestrator", question: CHAIR.question, answer: CHAIR.answer, options: CHAIR.options, panes: [{ pane: 3, label: "S4-04" }, { pane: 4, label: "S4-05" }], yours: null }] });
    expect(list.roles.map((r: any) => r.id)).not.toContain("cold_read");
    const c = get("/input", `id=${s.runId}&pane=3`);
    expect(c).toMatchObject({ pane: 3, label: "S4-04", has_set: false, row: null, before: [{ label: "S4-01" }, { label: "S4-02" }, { label: "S4-03" }], after: [{ label: "S4-05" }] });
    expect(c.sha).toBeTruthy();
    expect(get("/input", `id=${s.runId}&pane=0`)).toMatchObject({ before: [], after: [{ pane: 1 }] });
  });

  it("keeps a decision, or overrules it: then it is theirs, with a finding on each pane", () => {
    const s = seedAuto({ roles: ["anatomy", "environment"] });
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" }, { 1: [{ message: "Thumb on the wrong side", box: BOX }] });
    ok("sbr_story_decision", CHAIR, ORC);
    expect(post("/input/answer", { id: s.runId, item: "SD-9", keep: true }).json.error).toContain("not a story decision");
    expect(post("/input/answer", { id: s.runId, item: "SD-1", keep: true }).json).toMatchObject({ kept: true, holds: "Toward the console." });
    expect(get("/input", `id=${s.runId}`)).toMatchObject({ open: 0, items: [{ status: "kept" }] });
    const before = ledgerLite(s.runId).length;
    const out = post("/input/answer", { id: s.runId, item: "SD-1", answer: "Toward the hatch." }).json;
    expect(out).toMatchObject({ kept: false, holds: "Toward the hatch.", findings: [expect.stringMatching(/^SB-F/), expect.stringMatching(/^SB-F/)] });
    const mine = ledgerLite(s.runId).filter((e) => out.findings.includes(e.id));
    expect(ledgerLite(s.runId)).toHaveLength(before + 2);
    expect(mine.map((e) => [e.pane, e.role, e.severity, e.status, e.message])).toEqual([3, 4].map((p) => [p, "environment", "MAJOR", "open", "Story decision SD-1, by the owner: Which way does the command chair face? → Toward the hatch."]));
    expect(get("/input", `id=${s.runId}`).items[0]).toMatchObject({ status: "overruled", yours: "Toward the hatch.", findings: out.findings });
    // The same answer again files nothing; the run cannot decide it back.
    post("/input/answer", { id: s.runId, item: "SD-1", answer: "Toward the hatch." });
    expect(ledgerLite(s.runId)).toHaveLength(before + 2);
    expect(ok("sbr_story_decision", CHAIR, ORC)).toMatchObject({ id: "SD-1", recorded: false, holds: "Toward the hatch." });
    expect(storyLines(run(s.runId), [4]).pop()).toBe("- SD-1 (panes 3, 4): Which way does the command chair face? → Toward the hatch. [FINAL]");
    // A session's token is no owner.
    expect(post("/input/answer", { id: s.runId, item: "SD-1", keep: true }).status).toBe(200);
  });

  it("takes a note of the owner's own on any pane", () => {
    const s = seedAuto({ roles: ["anatomy", "environment"] });
    expect(post("/input/add", { id: s.runId, pane: 1, about: "nobody", text: "x" }).json.error).toContain("about must be one of");
    expect(post("/input/add", { id: s.runId, pane: 1, about: "anatomy", text: "" }).json.error).toContain("text");
    const out = post("/input/add", { id: s.runId, pane: 1, about: "anatomy", text: "The left hand has six fingers." }).json;
    expect(out).toMatchObject({ item: "SD-1", finding: expect.stringMatching(/^SB-F/) });
    expect(ledgerLite(s.runId).find((e) => e.id === out.finding)).toMatchObject({ pane: 1, role: "anatomy", severity: "MAJOR", message: "The owner: The left hand has six fingers." });
    expect(get("/input", `id=${s.runId}`)).toMatchObject({ open: 0, items: [{ id: "SD-1", status: "yours", by: "You", question: "Your note on S4-02", answer: "The left hand has six fingers." }] });
  });
});
