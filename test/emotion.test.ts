// The emotion reviewer (1.18.0): faces that are overdone for their moment, or
// show the wrong feeling, are findings; the artist is told to keep faces
// restrained from the start.

import { describe, expect, it } from "vitest";
import { artistPrompt, coverLines } from "../src/prompt";
import { ledgerLite } from "../src/records";
import { REVIEWER_ROLES } from "../src/types";
import { BOX, err, ok, run, seedAuto } from "./autoSeed";

describe("the emotion reviewer", () => {
  it("is a reviewer role that reads every face against its moment", () => {
    expect(REVIEWER_ROLES).toContain("emotion");
    const s = seedAuto({ roles: ["emotion"] });
    const me = { sessionId: "r-m" };
    const brief = ok("sbr_brief", { review_id: s.reviewId, role: "emotion" }, me);
    expect(brief.instructions).toContain("an OVERDONE face: a gaping or wide-open mouth");
    expect(brief.instructions).toContain("the WRONG emotion");
    expect(brief.report_shape).toContain("verdict: fits | too-strong | too-weak | wrong-emotion | no-face");
    ok("sbr_pane_start", { pane: 2 }, me);
    expect(err("sbr_report", { data: { panes: [{ pane: 2, verdict: "screaming" }] } }, me)).toContain("verdict");
    // The face it should have, in words, is its example.
    const f = ok("sbr_finding", { pane: 2, severity: "MAJOR", message: "Mara's mouth gapes in a quiet beat; the row has her listening.", fix: "Lips closed, jaw relaxed, eyes toward the hatch.", box: BOX, example: { kind: "words", note: "the face it should have", words: "Lips closed, jaw relaxed, eyes narrowed toward the hatch." } }, me);
    expect(f.error).toBeUndefined();
    expect(ledgerLite(s.runId).find((e) => e.role === "emotion")).toMatchObject({ role: "emotion", pane: 2, severity: "MAJOR" });
    expect(run(s.runId).settings.roles).toEqual(["emotion"]);
  });

  it("has the artist and the fix desk keep faces restrained", () => {
    expect(coverLines("codex:x").join("\n")).toContain("FACES are restrained and realistic. Mouths are CLOSED or barely parted");
    expect(coverLines("grok:x").join("\n")).toContain("No gaping mouths");
    const s = seedAuto({ roles: ["emotion"] });
    expect(artistPrompt({ ...run(s.runId), mode: "write", artist_model: "codex:x" } as any)).toContain("No gaping mouths, no bulging eyes");
  });
});
